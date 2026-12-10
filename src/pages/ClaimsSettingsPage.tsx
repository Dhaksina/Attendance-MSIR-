import React, { useState } from 'react';
import {
  Receipt,
  ShieldCheck,
  Save,
  Sliders,
  MapPin,
  CalendarClock,
  CheckCircle2,
  AlertCircle,
  Search,
  Plus,
  Trash2,
  Users,
  Wallet,
  Sparkles,
  Lock,
} from 'lucide-react';
import { useClaims } from '../context/ClaimsContext';
import { useAttendance } from '../context/AttendanceContext';
import { useAuth } from '../context/AuthContext';
import {
  CompanyClaimsSettings,
  ExpenseCategoryConfig,
  LateSubmissionException,
} from '../types/claims';
import { formatINR } from '../utils/claimsCurrency';

export const ClaimsSettingsPage: React.FC = () => {
  const { user } = useAuth();
  const { employees } = useAttendance();
  const {
    companyId,
    entitlement,
    claimsSettings,
    updatePackageEntitlement,
    updateClaimsSettings,
  } = useClaims();

  const [editedDraft, setEditedDraft] = useState<CompanyClaimsSettings | null>(null);
  const draft = editedDraft ?? claimsSettings;
  const setDraft = (updater: (prev: CompanyClaimsSettings) => CompanyClaimsSettings) => {
    setEditedDraft((prev) => updater(prev ?? claimsSettings));
  };
  const [activeTab, setActiveTab] = useState<
    'policies' | 'categories' | 'designations' | 'site-allowance' | 'late-exceptions'
  >('policies');
  const [designationSearch, setDesignationSearch] = useState('');
  const [employeeSearch, setEmployeeSearch] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [saveBanner, setSaveBanner] = useState<string | null>(null);

  // Late submission exception form state
  const [excEmployeeId, setExcEmployeeId] = useState('');
  const [excClaimMonth, setExcClaimMonth] = useState(() => {
    const now = new Date();
    const prevMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    return `${prevMonth.getFullYear()}-${String(prevMonth.getMonth() + 1).padStart(2, '0')}`;
  });
  const [excExtendedDate, setExcExtendedDate] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() + 3);
    return d.toISOString().split('T')[0];
  });
  const [excReason, setExcReason] = useState('');

  const handleSaveSettings = async () => {
    setIsSaving(true);
    setSaveBanner(null);
    try {
      await updateClaimsSettings(draft);
      setEditedDraft(null);
      setSaveBanner('All company Claims policies, caps, and site allowance rates saved to Firestore.');
      setTimeout(() => setSaveBanner(null), 4000);
    } finally {
      setIsSaving(false);
    }
  };

  const handleCategoryChange = (
    key: ExpenseCategoryConfig['key'],
    field: keyof ExpenseCategoryConfig,
    value: any
  ) => {
    setDraft((prev) => ({
      ...prev,
      categories: prev.categories.map((cat) =>
        cat.key === key ? { ...cat, [field]: value } : cat
      ),
    }));
  };

  const handleDesignationCapChange = (
    designation: string,
    field: 'mealLocalDailyCap' | 'mealOutstationDailyCap' | 'lodgeLocalDailyCap' | 'lodgeOutstationDailyCap',
    value: number
  ) => {
    setDraft((prev) => ({
      ...prev,
      designationCaps: prev.designationCaps.map((dc) =>
        dc.designation === designation ? { ...dc, [field]: Math.max(0, value || 0) } : dc
      ),
    }));
  };

  const handleSiteAllowanceChange = (
    employeeId: string,
    field: 'enabled' | 'dailyRate',
    value: boolean | number
  ) => {
    setDraft((prev) => {
      const existing = prev.employeeSiteAllowance[employeeId] || {
        employeeId,
        enabled: false,
        dailyRate: 250,
      };
      return {
        ...prev,
        employeeSiteAllowance: {
          ...prev.employeeSiteAllowance,
          [employeeId]: {
            ...existing,
            [field]: value,
            updatedAt: new Date().toISOString(),
            updatedBy: user?.name || 'HR Administrator',
          },
        },
      };
    });
  };

  const handleAddLateException = (e: React.FormEvent) => {
    e.preventDefault();
    if (!excEmployeeId || !excReason.trim() || !excExtendedDate) return;
    const emp = employees.find((item) => item.employeeId === excEmployeeId);
    if (!emp) return;

    const newException: LateSubmissionException = {
      id: `EXC-${Date.now()}`,
      employeeId: emp.employeeId,
      employeeName: emp.fullName,
      claimMonth: excClaimMonth,
      extendedUntilDate: excExtendedDate,
      reason: excReason.trim(),
      authorizedBy: `${user?.name || 'HR Administrator'} (${user?.employeeId || 'ADMIN'})`,
      authorizedAt: new Date().toISOString(),
    };

    const updatedExceptions = [newException, ...(draft.lateSubmissionExceptions || [])];
    setDraft((prev) => ({ ...prev, lateSubmissionExceptions: updatedExceptions }));
    setExcReason('');
  };

  const handleRemoveLateException = (id: string) => {
    setDraft((prev) => ({
      ...prev,
      lateSubmissionExceptions: (prev.lateSubmissionExceptions || []).filter((ex) => ex.id !== id),
    }));
  };

  const filteredDesignations = draft.designationCaps.filter((d) =>
    d.designation.toLowerCase().includes(designationSearch.toLowerCase())
  );

  const filteredEmployees = employees.filter(
    (emp) =>
      emp.fullName.toLowerCase().includes(employeeSearch.toLowerCase()) ||
      emp.employeeId.toLowerCase().includes(employeeSearch.toLowerCase()) ||
      emp.department.toLowerCase().includes(employeeSearch.toLowerCase())
  );

  return (
    <div className="space-y-6 sm:space-y-8 animate-fade-in pb-12">
      {/* Header */}
      <div className="bg-white rounded-3xl p-6 sm:p-7 border border-[#E4EAF1] shadow-soft-xs flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-bold uppercase tracking-wider text-white bg-[#123B66] px-2.5 py-0.5 rounded-full flex items-center gap-1">
              <ShieldCheck className="w-3.5 h-3.5 text-[#F5C542]" />
              Company Policy & Entitlement
            </span>
            <span className="text-xs font-bold text-[#3D78C5] bg-[#EAF2FB] px-2.5 py-0.5 rounded-full">
              Company ID: {companyId}
            </span>
          </div>
          <h2 className="text-2xl sm:text-3xl font-extrabold text-[#172033] tracking-tight mt-2">
            Claims & Reimbursement Settings
          </h2>
          <p className="text-xs sm:text-sm text-[#667085] mt-1 max-w-2xl">
            Configure package entitlement, expense caps, mileage & meal rules, monthly deadlines, and employee site allowance rates.
          </p>
        </div>

        <button
          type="button"
          onClick={handleSaveSettings}
          disabled={isSaving}
          className="px-5 py-3 rounded-2xl font-extrabold text-xs sm:text-sm text-white bg-[#123B66] hover:bg-[#1a4a7f] shadow-soft-xs transition-colors flex items-center justify-center gap-2 self-start lg:self-auto disabled:opacity-60"
        >
          <Save className="w-4 h-4 text-[#F5C542]" />
          <span>{isSaving ? 'Saving to Firestore...' : 'Save Claims Configuration'}</span>
        </button>
      </div>

      {saveBanner && (
        <div className="bg-emerald-50 border border-emerald-200 text-emerald-900 p-4 rounded-2xl flex items-center gap-3 text-xs font-semibold animate-fade-in">
          <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" />
          <span>{saveBanner}</span>
        </div>
      )}

      {/* Company Package Entitlement Card */}
      <div className="bg-gradient-to-r from-[#123B66] via-[#174679] to-[#245C99] rounded-3xl p-6 text-white shadow-soft-sm flex flex-col lg:flex-row lg:items-center justify-between gap-5">
        <div className="space-y-1.5">
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-[#F5C542]" />
            <span className="text-[11px] font-bold uppercase tracking-wider text-[#F5C542]">
              Active Software Subscription
            </span>
          </div>
          <h3 className="text-lg sm:text-xl font-extrabold">
            Current Package: {entitlement.packageType}
          </h3>
          <p className="text-xs text-blue-100 max-w-xl">
            Claims & Reimbursement is an optional add-on. Switching to <strong>HRMS Standard</strong> immediately hides Claims navigation and locks access across Employee, Manager, and Admin portals.
          </p>
        </div>

        <div className="flex items-center gap-2 bg-white/10 p-1.5 rounded-2xl border border-white/15 shrink-0 self-start lg:self-auto">
          <button
            type="button"
            onClick={() => updatePackageEntitlement('HRMS Standard')}
            className={`px-4 py-2 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 ${
              entitlement.packageType === 'HRMS Standard'
                ? 'bg-white text-[#123B66] shadow-soft-xs'
                : 'text-white/80 hover:text-white'
            }`}
          >
            <Lock className="w-3.5 h-3.5" />
            <span>HRMS Standard</span>
          </button>
          <button
            type="button"
            onClick={() => updatePackageEntitlement('HRMS + Claims')}
            className={`px-4 py-2 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 ${
              entitlement.packageType === 'HRMS + Claims'
                ? 'bg-[#F5C542] text-[#172033] shadow-soft-xs'
                : 'text-white/80 hover:text-white'
            }`}
          >
            <Receipt className="w-3.5 h-3.5" />
            <span>HRMS + Claims</span>
          </button>
        </div>
      </div>

      {/* Sub-navigation Tabs */}
      <div className="flex flex-wrap gap-2">
        {[
          { id: 'policies' as const, label: 'Core Rules & Deadlines', icon: Sliders },
          { id: 'categories' as const, label: 'Categories & Common Caps', icon: Receipt },
          { id: 'designations' as const, label: 'Designation Meal & Lodge Caps', icon: Users },
          { id: 'site-allowance' as const, label: 'Employee Site Allowance', icon: MapPin },
          { id: 'late-exceptions' as const, label: 'Late Submission Exceptions', icon: CalendarClock },
        ].map((tab) => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`px-4 py-2.5 rounded-2xl text-xs font-bold transition-all flex items-center gap-2 border ${
                active
                  ? 'bg-[#123B66] text-white border-[#123B66] shadow-soft-xs'
                  : 'bg-white text-[#667085] border-[#E4EAF1] hover:bg-[#EAF2FB] hover:text-[#123B66]'
              }`}
            >
              <Icon className={`w-4 h-4 ${active ? 'text-[#F5C542]' : 'text-[#3D78C5]'}`} />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* Tab 1: Core Rules & Deadlines */}
      {activeTab === 'policies' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div className="bg-white rounded-3xl p-6 border border-[#E4EAF1] shadow-soft-xs space-y-4">
            <h3 className="font-extrabold text-[#172033] text-base pb-3 border-b border-[#E4EAF1] flex items-center gap-2">
              <Sliders className="w-4 h-4 text-[#3D78C5]" />
              Mileage, Meal & Submission Cutoff Rules
            </h3>

            <div>
              <label className="text-xs font-bold text-[#172033] block mb-1">
                Own Bike Fixed Rate (₹ per km)
              </label>
              <input
                type="number"
                step="0.10"
                min="0"
                value={draft.ownBikeRatePerKm}
                onChange={(e) =>
                  setDraft((p) => ({ ...p, ownBikeRatePerKm: parseFloat(e.target.value) || 0 }))
                }
                className="w-full px-3.5 py-2.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-sm font-mono font-bold text-[#172033] focus:outline-none focus:border-[#3D78C5]"
              />
              <p className="text-[11px] text-[#667085] mt-1">
                Default ₹4.50/km. Employees enter total kilometres; separate petrol bills are blocked.
              </p>
            </div>

            <div>
              <label className="text-xs font-bold text-[#172033] block mb-1">
                Daily Meal Receipt-Mandatory Threshold (₹)
              </label>
              <input
                type="number"
                min="0"
                value={draft.mealReceiptRequiredAbove}
                onChange={(e) =>
                  setDraft((p) => ({
                    ...p,
                    mealReceiptRequiredAbove: parseFloat(e.target.value) || 0,
                  }))
                }
                className="w-full px-3.5 py-2.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-sm font-mono font-bold text-[#172033] focus:outline-none focus:border-[#3D78C5]"
              />
              <p className="text-[11px] text-[#667085] mt-1">
                Applied to combined meal spend per employee per day (personal + company advance). Default ₹350/day.
              </p>
            </div>

            <div>
              <label className="text-xs font-bold text-[#172033] block mb-1">
                Monthly Submission Deadline (Day of Following Month)
              </label>
              <input
                type="number"
                min="1"
                max="28"
                value={draft.submissionDeadlineDay}
                onChange={(e) =>
                  setDraft((p) => ({
                    ...p,
                    submissionDeadlineDay: Math.min(28, Math.max(1, parseInt(e.target.value, 10) || 3)),
                  }))
                }
                className="w-full px-3.5 py-2.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-sm font-mono font-bold text-[#172033] focus:outline-none focus:border-[#3D78C5]"
              />
              <p className="text-[11px] text-[#667085] mt-1">
                Default: 3rd of the following month. After this date, employee submissions require an Admin exception.
              </p>
            </div>
          </div>

          <div className="bg-white rounded-3xl p-6 border border-[#E4EAF1] shadow-soft-xs space-y-4">
            <h3 className="font-extrabold text-[#172033] text-base pb-3 border-b border-[#E4EAF1] flex items-center gap-2">
              <Wallet className="w-4 h-4 text-[#3D78C5]" />
              Advance Ledger & Exception Controls
            </h3>

            <div>
              <label className="text-xs font-bold text-[#172033] block mb-1">
                Advance Settlement Period Limit (Days, max 30)
              </label>
              <input
                type="number"
                min="1"
                max="30"
                value={draft.advanceSettlementMaxDays}
                onChange={(e) =>
                  setDraft((p) => ({
                    ...p,
                    advanceSettlementMaxDays: Math.min(
                      30,
                      Math.max(1, parseInt(e.target.value, 10) || 30)
                    ),
                  }))
                }
                className="w-full px-3.5 py-2.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-sm font-mono font-bold text-[#172033] focus:outline-none focus:border-[#3D78C5]"
              />
              <p className="text-[11px] text-[#667085] mt-1">
                Configurable up to 30 days (1 month). One site advance can cover multiple visits within this window.
              </p>
            </div>

            <label className="flex items-center justify-between p-4 bg-[#F8FAFC] rounded-2xl border border-[#E4EAF1] cursor-pointer">
              <div className="pr-4">
                <span className="text-xs font-bold text-[#172033] block">
                  Allow Late Claims with Admin Exception
                </span>
                <span className="text-[11px] text-[#667085]">
                  When enabled, employees granted an Admin exception can submit after the monthly deadline.
                </span>
              </div>
              <input
                type="checkbox"
                checked={draft.allowLateSubmissionsWithException}
                onChange={(e) =>
                  setDraft((p) => ({ ...p, allowLateSubmissionsWithException: e.target.checked }))
                }
                className="w-5 h-5 rounded text-[#3D78C5]"
              />
            </label>

            <label className="flex items-center justify-between p-4 bg-[#F8FAFC] rounded-2xl border border-[#E4EAF1] cursor-pointer">
              <div className="pr-4">
                <span className="text-xs font-bold text-[#172033] block">
                  Allow Additional Advance if Unsettled Advance Exists
                </span>
                <span className="text-[11px] text-[#667085]">
                  Requires Admin to record a mandatory exception reason when issuing overlapping advances.
                </span>
              </div>
              <input
                type="checkbox"
                checked={draft.allowAdvanceWhenUnsettledExists}
                onChange={(e) =>
                  setDraft((p) => ({ ...p, allowAdvanceWhenUnsettledExists: e.target.checked }))
                }
                className="w-5 h-5 rounded text-[#3D78C5]"
              />
            </label>

            <div className="p-3.5 rounded-2xl bg-[#EAF2FB] border border-[#CBE0F7] text-[11px] text-[#123B66] flex items-start gap-2">
              <AlertCircle className="w-4 h-4 text-[#3D78C5] shrink-0 mt-0.5" />
              <span>
                Claims & Advances are isolated from HRMS Payroll. Reimbursements and cash returns never alter salary figures automatically.
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Tab 2: Expense Categories & Common Caps */}
      {activeTab === 'categories' && (
        <div className="bg-white rounded-3xl p-6 border border-[#E4EAF1] shadow-soft-xs overflow-x-auto">
          <div className="mb-4">
            <h3 className="font-extrabold text-[#172033] text-base">
              Expense Categories & Local / Outstation Caps
            </h3>
            <p className="text-xs text-[#667085] mt-0.5">
              Bus/train and cab caps are common across designations. Lodge and meal caps can also be tailored per designation in the next tab.
            </p>
          </div>

          <table className="w-full text-left border-collapse min-w-[780px]">
            <thead>
              <tr className="border-b border-[#E4EAF1] text-[11px] font-bold uppercase tracking-wider text-[#667085]">
                <th className="py-3 px-3">Active</th>
                <th className="py-3 px-3">Expense Category</th>
                <th className="py-3 px-3">Receipt Rule</th>
                <th className="py-3 px-3">Local Cap (₹)</th>
                <th className="py-3 px-3">Outstation Cap (₹)</th>
                <th className="py-3 px-3">Policy Notes</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E4EAF1]/70 text-xs">
              {draft.categories.map((cat) => (
                <tr key={cat.key} className="hover:bg-[#F8FAFC]">
                  <td className="py-3 px-3">
                    <input
                      type="checkbox"
                      checked={cat.enabled}
                      onChange={(e) => handleCategoryChange(cat.key, 'enabled', e.target.checked)}
                      className="w-4 h-4 rounded text-[#3D78C5]"
                    />
                  </td>
                  <td className="py-3 px-3 font-bold text-[#172033]">{cat.label}</td>
                  <td className="py-3 px-3">
                    {cat.key === 'meals' ? (
                      <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-50 text-amber-800 border border-amber-200">
                        Required &gt; {formatINR(draft.mealReceiptRequiredAbove)}/day
                      </span>
                    ) : cat.requiresReceipt ? (
                      <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-blue-50 text-[#123B66] border border-blue-200">
                        Mandatory
                      </span>
                    ) : (
                      <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 text-[#667085]">
                        Auto / Distance
                      </span>
                    )}
                  </td>
                  <td className="py-3 px-3">
                    {cat.hasCap ? (
                      <input
                        type="number"
                        min="0"
                        value={cat.localCap ?? 0}
                        onChange={(e) =>
                          handleCategoryChange(cat.key, 'localCap', parseFloat(e.target.value) || 0)
                        }
                        className="w-28 px-2.5 py-1.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-lg font-mono font-bold text-[#172033]"
                      />
                    ) : (
                      <span className="text-[#667085] font-medium">No Fixed Cap</span>
                    )}
                  </td>
                  <td className="py-3 px-3">
                    {cat.hasCap ? (
                      <input
                        type="number"
                        min="0"
                        value={cat.outstationCap ?? 0}
                        onChange={(e) =>
                          handleCategoryChange(
                            cat.key,
                            'outstationCap',
                            parseFloat(e.target.value) || 0
                          )
                        }
                        className="w-28 px-2.5 py-1.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-lg font-mono font-bold text-[#172033]"
                      />
                    ) : (
                      <span className="text-[#667085] font-medium">No Fixed Cap</span>
                    )}
                  </td>
                  <td className="py-3 px-3 text-[11px] text-[#667085] max-w-xs">{cat.notes}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Tab 3: Designation-wise Meal & Lodge Limits */}
      {activeTab === 'designations' && (
        <div className="bg-white rounded-3xl p-6 border border-[#E4EAF1] shadow-soft-xs space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h3 className="font-extrabold text-[#172033] text-base">
                Designation-Wise Meal & Lodging Daily Caps
              </h3>
              <p className="text-xs text-[#667085] mt-0.5">
                Configure separate daily local and outstation limits for Lodge/Hotel and Meals per designation.
              </p>
            </div>
            <div className="relative w-full sm:w-64">
              <Search className="w-4 h-4 text-[#667085] absolute left-3 top-2.5" />
              <input
                type="text"
                placeholder="Filter designation..."
                value={designationSearch}
                onChange={(e) => setDesignationSearch(e.target.value)}
                className="w-full pl-9 pr-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs focus:outline-none focus:border-[#3D78C5]"
              />
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse min-w-[760px]">
              <thead>
                <tr className="border-b border-[#E4EAF1] text-[11px] font-bold uppercase tracking-wider text-[#667085]">
                  <th className="py-3 px-3">Designation</th>
                  <th className="py-3 px-3">Meals Local (₹/day)</th>
                  <th className="py-3 px-3">Meals Outstation (₹/day)</th>
                  <th className="py-3 px-3">Lodge Local (₹/night)</th>
                  <th className="py-3 px-3">Lodge Outstation (₹/night)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E4EAF1]/70 text-xs">
                {filteredDesignations.map((dc) => (
                  <tr key={dc.designation} className="hover:bg-[#F8FAFC]">
                    <td className="py-2.5 px-3 font-bold text-[#172033]">{dc.designation}</td>
                    <td className="py-2.5 px-3">
                      <input
                        type="number"
                        min="0"
                        value={dc.mealLocalDailyCap}
                        onChange={(e) =>
                          handleDesignationCapChange(
                            dc.designation,
                            'mealLocalDailyCap',
                            parseFloat(e.target.value)
                          )
                        }
                        className="w-28 px-2.5 py-1.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-lg font-mono font-bold"
                      />
                    </td>
                    <td className="py-2.5 px-3">
                      <input
                        type="number"
                        min="0"
                        value={dc.mealOutstationDailyCap}
                        onChange={(e) =>
                          handleDesignationCapChange(
                            dc.designation,
                            'mealOutstationDailyCap',
                            parseFloat(e.target.value)
                          )
                        }
                        className="w-28 px-2.5 py-1.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-lg font-mono font-bold"
                      />
                    </td>
                    <td className="py-2.5 px-3">
                      <input
                        type="number"
                        min="0"
                        value={dc.lodgeLocalDailyCap}
                        onChange={(e) =>
                          handleDesignationCapChange(
                            dc.designation,
                            'lodgeLocalDailyCap',
                            parseFloat(e.target.value)
                          )
                        }
                        className="w-28 px-2.5 py-1.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-lg font-mono font-bold"
                      />
                    </td>
                    <td className="py-2.5 px-3">
                      <input
                        type="number"
                        min="0"
                        value={dc.lodgeOutstationDailyCap}
                        onChange={(e) =>
                          handleDesignationCapChange(
                            dc.designation,
                            'lodgeOutstationDailyCap',
                            parseFloat(e.target.value)
                          )
                        }
                        className="w-28 px-2.5 py-1.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-lg font-mono font-bold"
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Tab 4: Employee Site Allowance Config */}
      {activeTab === 'site-allowance' && (
        <div className="bg-white rounded-3xl p-6 border border-[#E4EAF1] shadow-soft-xs space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h3 className="font-extrabold text-[#172033] text-base">
                Employee Site Allowance Eligibility & Daily Rates
              </h3>
              <p className="text-xs text-[#667085] mt-0.5">
                Uniform daily allowance rate applies to both local & outstation visits. Calculated strictly on verified <strong>Present</strong> attendance days (Half Day Leave / Absent / Leave / Holiday = ₹0).
              </p>
            </div>
            <div className="relative w-full sm:w-64">
              <Search className="w-4 h-4 text-[#667085] absolute left-3 top-2.5" />
              <input
                type="text"
                placeholder="Search employee..."
                value={employeeSearch}
                onChange={(e) => setEmployeeSearch(e.target.value)}
                className="w-full pl-9 pr-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs focus:outline-none focus:border-[#3D78C5]"
              />
            </div>
          </div>

          {filteredEmployees.length === 0 ? (
            <div className="p-8 text-center text-xs text-[#667085] bg-[#F8FAFC] rounded-2xl border border-[#E4EAF1]">
              No matching employees found in directory.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse min-w-[680px]">
                <thead>
                  <tr className="border-b border-[#E4EAF1] text-[11px] font-bold uppercase tracking-wider text-[#667085]">
                    <th className="py-3 px-3">Employee</th>
                    <th className="py-3 px-3">Designation & Dept</th>
                    <th className="py-3 px-3">Site Allowance Enabled</th>
                    <th className="py-3 px-3">Daily Allowance Rate (₹ / Present Day)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E4EAF1]/70 text-xs">
                  {filteredEmployees.map((emp) => {
                    const cfg = draft.employeeSiteAllowance[emp.employeeId] || {
                      employeeId: emp.employeeId,
                      enabled: false,
                      dailyRate: 250,
                    };
                    return (
                      <tr key={emp.employeeId} className="hover:bg-[#F8FAFC]">
                        <td className="py-3 px-3">
                          <p className="font-bold text-[#172033]">{emp.fullName}</p>
                          <p className="text-[11px] text-[#667085] font-mono">{emp.employeeId}</p>
                        </td>
                        <td className="py-3 px-3">
                          <p className="font-semibold text-[#172033]">{emp.designation}</p>
                          <p className="text-[11px] text-[#667085]">{emp.department}</p>
                        </td>
                        <td className="py-3 px-3">
                          <label className="inline-flex items-center gap-2 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={cfg.enabled}
                              onChange={(e) =>
                                handleSiteAllowanceChange(emp.employeeId, 'enabled', e.target.checked)
                              }
                              className="w-4 h-4 rounded text-[#3D78C5]"
                            />
                            <span
                              className={`text-xs font-bold ${
                                cfg.enabled ? 'text-emerald-700' : 'text-[#667085]'
                              }`}
                            >
                              {cfg.enabled ? 'Eligible' : 'Disabled'}
                            </span>
                          </label>
                        </td>
                        <td className="py-3 px-3">
                          <input
                            type="number"
                            min="0"
                            disabled={!cfg.enabled}
                            value={cfg.dailyRate}
                            onChange={(e) =>
                              handleSiteAllowanceChange(
                                emp.employeeId,
                                'dailyRate',
                                parseFloat(e.target.value) || 0
                              )
                            }
                            className="w-32 px-3 py-1.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-lg font-mono font-bold text-[#172033] disabled:opacity-45"
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Tab 5: Late Submission Exceptions */}
      {activeTab === 'late-exceptions' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <form
            onSubmit={handleAddLateException}
            className="lg:col-span-5 bg-white rounded-3xl p-6 border border-[#E4EAF1] shadow-soft-xs space-y-4"
          >
            <h3 className="font-extrabold text-[#172033] text-base pb-3 border-b border-[#E4EAF1]">
              Authorize Late Submission Exception
            </h3>

            <div>
              <label className="text-xs font-bold text-[#172033] block mb-1">Employee</label>
              <select
                value={excEmployeeId}
                onChange={(e) => setExcEmployeeId(e.target.value)}
                required
                className="w-full px-3 py-2.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs font-semibold"
              >
                <option value="">Select Employee...</option>
                {employees.map((emp) => (
                  <option key={emp.employeeId} value={emp.employeeId}>
                    {emp.fullName} ({emp.employeeId})
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-bold text-[#172033] block mb-1">Claim Month</label>
                <input
                  type="month"
                  value={excClaimMonth}
                  onChange={(e) => setExcClaimMonth(e.target.value)}
                  required
                  className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs font-mono"
                />
              </div>
              <div>
                <label className="text-xs font-bold text-[#172033] block mb-1">Extended Until</label>
                <input
                  type="date"
                  value={excExtendedDate}
                  onChange={(e) => setExcExtendedDate(e.target.value)}
                  required
                  className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs font-mono"
                />
              </div>
            </div>

            <div>
              <label className="text-xs font-bold text-[#172033] block mb-1">
                Admin Exception Reason
              </label>
              <textarea
                rows={3}
                placeholder="e.g. Extended customer site calibration in Erode until 4th..."
                value={excReason}
                onChange={(e) => setExcReason(e.target.value)}
                required
                className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs"
              />
            </div>

            <button
              type="submit"
              className="w-full py-2.5 rounded-xl font-bold text-xs text-white bg-[#123B66] hover:bg-[#1a4a7f] flex items-center justify-center gap-1.5"
            >
              <Plus className="w-4 h-4 text-[#F5C542]" />
              <span>Add Exception (Click Save Above to Sync)</span>
            </button>
          </form>

          <div className="lg:col-span-7 bg-white rounded-3xl p-6 border border-[#E4EAF1] shadow-soft-xs space-y-3">
            <h3 className="font-extrabold text-[#172033] text-base pb-3 border-b border-[#E4EAF1]">
              Active Late Submission Authorizations ({(draft.lateSubmissionExceptions || []).length})
            </h3>
            {(draft.lateSubmissionExceptions || []).length === 0 ? (
              <div className="p-8 text-center text-xs text-[#667085] bg-[#F8FAFC] rounded-2xl border border-[#E4EAF1]">
                No late submission exceptions authorized yet. Standard deadline is day{' '}
                {draft.submissionDeadlineDay} of the following month.
              </div>
            ) : (
              <div className="space-y-2.5">
                {draft.lateSubmissionExceptions.map((exc) => (
                  <div
                    key={exc.id}
                    className="p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] flex items-start justify-between gap-3"
                  >
                    <div className="space-y-1 text-xs">
                      <div className="flex items-center gap-2">
                        <span className="font-bold text-[#172033]">{exc.employeeName}</span>
                        <span className="font-mono text-[11px] text-[#3D78C5] bg-[#EAF2FB] px-2 py-0.5 rounded-full">
                          {exc.employeeId}
                        </span>
                        <span className="font-bold text-amber-800 bg-amber-50 px-2 py-0.5 rounded-full border border-amber-200">
                          Month: {exc.claimMonth}
                        </span>
                      </div>
                      <p className="text-[#667085]">{exc.reason}</p>
                      <p className="text-[11px] text-[#667085]">
                        Valid until <strong className="text-[#172033]">{exc.extendedUntilDate}</strong> • Authorized by {exc.authorizedBy}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleRemoveLateException(exc.id)}
                      className="p-1.5 text-red-500 hover:bg-red-50 rounded-lg"
                      title="Revoke exception"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
