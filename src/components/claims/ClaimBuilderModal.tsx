import React, { useMemo, useRef, useState } from 'react';
import { ModalPortal } from '../ui';
import {
  X,
  Plus,
  Trash2,
  Upload,
  AlertTriangle,
  CheckCircle2,
  MapPin,
  FileText,
  Save,
  Send,
  Receipt,
  Building2,
  Paperclip,
  Lock,
  ExternalLink,
  Edit2,
  Check,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useClaims } from '../../context/ClaimsContext';
import {
  ExpenseCategoryKey,
  ExpenseEntry,
  MonthlyClaim,
  PaymentSource,
  SiteVisit,
  TravelScope,
} from '../../types/claims';
import {
  checkSubmissionDeadline,
  evaluateClaimRulesAndTotals,
  MANUAL_EXPENSE_CATEGORY_KEYS,
} from '../../utils/claimsValidation';
import { computeBikeExpensePaise, formatPaiseAsINR, fromPaise } from '../../utils/claimsCurrency';
import {
  getAdvanceTotalsPaise,
  getClaimsSettingsPaise,
  getExpenseClaimedPaise,
  parseExactRupeeInputToPaise,
  readClaimAmountPaise,
} from '../../utils/claimsMoneyHelpers';
import {
  deleteClaimReceiptFile,
  uploadClaimReceiptFile,
} from '../../services/claimsStorageService';
import { getIstDateString, getIstNowParts } from '../../utils/dateUtils';

interface ClaimBuilderModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialClaim?: MonthlyClaim | null;
  defaultMonthKey?: string;
}

const createEmptyExpense = (
  visitStartDate: string,
  travelScope: TravelScope,
  defaultCategory: ExpenseCategoryKey = 'public_transport',
  defaultAdvanceId?: string
): ExpenseEntry => ({
  id: `EXP-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
  date: visitStartDate,
  category: defaultCategory,
  travelScope,
  description: '',
  kilometres: undefined,
  ratePerKm: undefined,
  stayCheckInDate: visitStartDate,
  stayCheckOutDate: visitStartDate,
  claimedAmount: 0,
  paymentSource: defaultAdvanceId ? 'advance' : 'personal',
  advanceId: defaultAdvanceId,
  receipts: [],
  isAboveCap: false,
  excessAmount: 0,
  status: 'Active',
});

const createEmptyVisit = (monthKey: string): SiteVisit => {
  const todayStr = getIstDateString();
  const defaultDate = todayStr.startsWith(monthKey) ? todayStr : `${monthKey}-01`;
  return {
    id: `VIS-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    customerName: '',
    siteLocation: '',
    travelScope: 'Local',
    startDate: defaultDate,
    endDate: defaultDate,
    purpose: '',
    expenses: [createEmptyExpense(defaultDate, 'Local')],
  };
};

export const ClaimBuilderModal: React.FC<ClaimBuilderModalProps> = ({
  isOpen,
  onClose,
  initialClaim,
  defaultMonthKey,
}) => {
  const { user } = useAuth();
  const {
    companyId,
    claimsEnabled,
    claimsSettings,
    claims,
    advances,
    saveClaimDraft,
    submitMonthlyClaim,
  } = useClaims();

  const [currentMonthDefault] = useState<string>(() => {
    if (initialClaim) return initialClaim.claimMonthKey;
    if (defaultMonthKey) return defaultMonthKey;
    const ist = getIstNowParts();
    return `${ist.year}-${String(ist.month).padStart(2, '0')}`;
  });

  const [claimMonthKey, setClaimMonthKey] = useState<string>(currentMonthDefault);
  const existingForMonth = useMemo(() => {
    const empId = user?.employeeId || '';
    const targetId = `${companyId}_${empId}_${claimMonthKey}`;
    return claims.find((c) => c.id === targetId) || null;
  }, [claims, companyId, user?.employeeId, claimMonthKey]);

  const [visits, setVisits] = useState<SiteVisit[]>(() => {
    if (initialClaim?.visits?.length) return initialClaim.visits;
    const empId = user?.employeeId || '';
    const existing = claims.find((c) => c.id === `${companyId}_${empId}_${currentMonthDefault}`);
    if (existing?.visits?.length) return existing.visits;
    return [createEmptyVisit(currentMonthDefault)];
  });

  // Tracks which single expense ID is open in the one-by-one editor per visit
  const [activeExpenseByVisit, setActiveExpenseByVisit] = useState<Record<string, string | null>>(() => {
    if (initialClaim?.visits?.length) return {};
    const empId = user?.employeeId || '';
    const existing = claims.find((c) => c.id === `${companyId}_${empId}_${currentMonthDefault}`);
    if (existing?.visits?.length) return {};
    const firstVisit = visits[0];
    return firstVisit?.expenses?.[0] ? { [firstVisit.id]: firstVisit.expenses[0].id } : {};
  });

  const [uploadingExpenseId, setUploadingExpenseId] = useState<string | null>(null);
  const [uploadNotice, setUploadNotice] = useState<string | null>(null);
  const [validationErrorList, setValidationErrorList] = useState<string[]>([]);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const isProcessingRef = useRef(false);

  const empId = user?.employeeId || '';
  const designation = user?.designation || 'Calibration Engineer';

  const myActiveAdvances = useMemo(
    () =>
      advances.filter(
        (a) =>
          a.employeeId.toLowerCase() === empId.toLowerCase() &&
          a.settlementStatus !== 'Closed' &&
          a.settlementStatus !== 'Settled'
      ),
    [advances, empId]
  );

  const enabledManualCategories = useMemo(
    () =>
      claimsSettings.categories.filter(
        (c) => c.enabled && MANUAL_EXPENSE_CATEGORY_KEYS.includes(c.key)
      ),
    [claimsSettings.categories]
  );

  const activeClaimStatus = existingForMonth?.status || 'Draft';
  const isLockedReadOnly =
    activeClaimStatus !== 'Draft' && activeClaimStatus !== 'Returned';

  const deadlineStatus = useMemo(
    () => checkSubmissionDeadline(claimMonthKey, empId, claimsSettings),
    [claimMonthKey, empId, claimsSettings]
  );

  const evaluated = useMemo(
    () => evaluateClaimRulesAndTotals(visits, designation, claimsSettings, initialClaim?.siteAllowance),
    [visits, designation, claimsSettings, initialClaim?.siteAllowance]
  );
  const { ownBikeRatePerKmPaise, mealReceiptRequiredAbovePaise } = useMemo(
    () => getClaimsSettingsPaise(claimsSettings),
    [claimsSettings]
  );

  if (!isOpen) return null;

  const handleMonthSwitch = (newMonthKey: string) => {
    setClaimMonthKey(newMonthKey);
    setErrorBanner(null);
    setValidationErrorList([]);
    const match = claims.find((c) => c.id === `${companyId}_${empId}_${newMonthKey}`);
    if (match && match.visits.length > 0) {
      setVisits(match.visits);
      setActiveExpenseByVisit({});
    } else {
      const freshVisit = createEmptyVisit(newMonthKey);
      setVisits([freshVisit]);
      setActiveExpenseByVisit({ [freshVisit.id]: freshVisit.expenses[0]?.id || null });
    }
  };

  const handleAddVisit = () => {
    const freshVisit = createEmptyVisit(claimMonthKey);
    setVisits((prev) => [...prev, freshVisit]);
    setActiveExpenseByVisit((prev) => ({
      ...prev,
      [freshVisit.id]: freshVisit.expenses[0]?.id || null,
    }));
  };

  const handleRemoveVisit = (visitId: string) => {
    setVisits((prev) => prev.filter((v) => v.id !== visitId));
    setActiveExpenseByVisit((prev) => {
      const next = { ...prev };
      delete next[visitId];
      return next;
    });
  };

  const updateVisitField = (visitId: string, field: keyof SiteVisit, value: any) => {
    setVisits((prev) =>
      prev.map((v) => {
        if (v.id !== visitId) return v;
        const updated = { ...v, [field]: value };
        if (field === 'travelScope') {
          updated.expenses = updated.expenses.map((e) => ({
            ...e,
            travelScope: value as TravelScope,
          }));
        }
        return updated;
      })
    );
  };

  const handleAddExpense = (visitId: string) => {
    const targetVisit = visits.find((v) => v.id === visitId);
    if (!targetVisit) return;
    const firstCat = enabledManualCategories[0]?.key || 'public_transport';
    const newExp = createEmptyExpense(
      targetVisit.startDate,
      targetVisit.travelScope,
      firstCat,
      targetVisit.advanceId
    );
    setVisits((prev) =>
      prev.map((v) =>
        v.id === visitId
          ? { ...v, expenses: [...v.expenses, newExp] }
          : v
      )
    );
    setActiveExpenseByVisit((prev) => ({ ...prev, [visitId]: newExp.id }));
  };

  const handleRemoveExpense = (visitId: string, expId: string) => {
    setVisits((prev) =>
      prev.map((v) =>
        v.id === visitId
          ? { ...v, expenses: v.expenses.filter((e) => e.id !== expId) }
          : v
      )
    );
    setActiveExpenseByVisit((prev) =>
      prev[visitId] === expId ? { ...prev, [visitId]: null } : prev
    );
  };

  const updateExpenseField = (
    visitId: string,
    expId: string,
    updates: Partial<ExpenseEntry>
  ) => {
    setVisits((prev) =>
      prev.map((v) => {
        if (v.id !== visitId) return v;
        return {
          ...v,
          expenses: v.expenses.map((e) => {
            if (e.id !== expId) return e;
            const merged = { ...e, ...updates };
            if (merged.category === 'own_bike') {
              const km = Number(merged.kilometres || 0);
              const rateRupees = fromPaise(ownBikeRatePerKmPaise);
              const bikePaise = computeBikeExpensePaise(rateRupees, km);
              merged.ratePerKm = rateRupees;
              merged.ratePerKmPaise = ownBikeRatePerKmPaise;
              merged.claimedAmount = fromPaise(bikePaise);
              merged.claimedPaise = bikePaise;
            }
            return merged;
          }),
        };
      })
    );
  };

  const handleUploadReceipt = async (
    visitId: string,
    expId: string,
    fileList: FileList | null
  ) => {
    if (!fileList || fileList.length === 0) return;
    const file = fileList[0];
    setUploadingExpenseId(expId);
    setErrorBanner(null);
    setUploadNotice(null);
    try {
      const claimId = `${companyId}_${empId}_${claimMonthKey}`;
      const res = await uploadClaimReceiptFile({
        companyId,
        employeeId: empId,
        claimId,
        expenseId: expId,
        file,
        uploadedBy: user?.name || empId,
        claimsEnabled,
      });
      if (res.notice) {
        setUploadNotice(res.notice);
      }
      setVisits((prev) =>
        prev.map((v) =>
          v.id === visitId
            ? {
                ...v,
                expenses: v.expenses.map((e) =>
                  e.id === expId
                    ? { ...e, receipts: [...(e.receipts || []), res.attachment] }
                    : e
                ),
              }
            : v
        )
      );
    } catch (err: any) {
      setErrorBanner(err?.message || 'Receipt upload failed.');
    } finally {
      setUploadingExpenseId(null);
    }
  };

  const handleRemoveReceipt = (visitId: string, expId: string, receiptId: string) => {
    const targetVisit = visits.find((v) => v.id === visitId);
    const targetExpense = targetVisit?.expenses.find((e) => e.id === expId);
    const targetReceipt = targetExpense?.receipts?.find((r) => r.id === receiptId);
    if (targetReceipt?.storagePath) {
      void deleteClaimReceiptFile(targetReceipt.storagePath).catch((cleanupErr: any) => {
        console.warn('Claim receipt cleanup failed:', cleanupErr?.code || 'unknown');
      });
    }
    setVisits((prev) =>
      prev.map((v) =>
        v.id === visitId
          ? {
              ...v,
              expenses: v.expenses.map((e) =>
                e.id === expId
                  ? { ...e, receipts: (e.receipts || []).filter((r) => r.id !== receiptId) }
                  : e
              ),
            }
          : v
      )
    );
  };

  const handleSaveDraft = async () => {
    if (isProcessingRef.current || isProcessing) return;
    setErrorBanner(null);
    setValidationErrorList([]);
    isProcessingRef.current = true;
    setIsProcessing(true);
    try {
      await saveClaimDraft(claimMonthKey, evaluated.visits);
      onClose();
    } catch (err: any) {
      setErrorBanner(err?.message || 'Failed to save draft.');
    } finally {
      isProcessingRef.current = false;
      setIsProcessing(false);
    }
  };

  const handleSubmit = async () => {
    if (isProcessingRef.current || isProcessing) return;
    setErrorBanner(null);
    setValidationErrorList([]);
    const isResubmit = existingForMonth?.status === 'Returned';
    if (!isResubmit && !deadlineStatus.canSubmit) {
      setErrorBanner(deadlineStatus.message);
      return;
    }
    if (evaluated.validationErrors.length > 0) {
      setErrorBanner(
        `Please resolve ${evaluated.validationErrors.length} policy check(s) before submitting:`
      );
      setValidationErrorList(evaluated.validationErrors);
      return;
    }
    isProcessingRef.current = true;
    setIsProcessing(true);
    try {
      await submitMonthlyClaim(claimMonthKey, evaluated.visits);
      onClose();
    } catch (err: any) {
      setErrorBanner(err?.message || 'Failed to submit claim.');
    } finally {
      isProcessingRef.current = false;
      setIsProcessing(false);
    }
  };

  return (
    <ModalPortal>
    <div className="fixed inset-0 z-[60] bg-black/50 backdrop-blur-sm flex items-center justify-center p-2 sm:p-4 overflow-y-auto animate-fade-in">
      <div className="bg-white rounded-3xl max-w-5xl w-full border border-[#E4EAF1] shadow-soft-2xl flex flex-col max-h-[92vh] overflow-hidden">
        {/* Modal Header */}
        <div className="p-5 sm:p-6 border-b border-[#E4EAF1] flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-[#F8FAFC]">
          <div>
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-bold uppercase tracking-wider px-2.5 py-0.5 rounded-full bg-[#123B66] text-white flex items-center gap-1">
                <Receipt className="w-3.5 h-3.5 text-[#F5C542]" />
                Consolidated Monthly Claim
              </span>
              <span className="text-[11px] font-bold px-2.5 py-0.5 rounded-full bg-[#EAF2FB] text-[#123B66]">
                Status: {activeClaimStatus}
              </span>
            </div>
            <h3 className="text-lg sm:text-xl font-extrabold text-[#172033] mt-1.5">
              {isLockedReadOnly
                ? `View Claim (${claimMonthKey})`
                : existingForMonth?.status === 'Returned'
                ? `Edit & Resubmit Returned Claim (${claimMonthKey})`
                : `Apply Monthly Expense Claim`}
            </h3>
          </div>

          <div className="flex items-center gap-3 self-start sm:self-auto">
            <div>
              <label className="text-[10px] font-bold uppercase text-[#667085] block">
                Claim Month
              </label>
              <input
                type="month"
                value={claimMonthKey}
                disabled={Boolean(initialClaim)}
                onChange={(e) => handleMonthSwitch(e.target.value)}
                className="px-3 py-1.5 bg-white border border-[#E4EAF1] rounded-xl text-xs font-mono font-bold text-[#172033] disabled:opacity-60"
              />
            </div>
            <button
              type="button"
              onClick={onClose}
              className="p-2 rounded-full bg-white border border-[#E4EAF1] text-[#667085] hover:bg-[#EAF2FB]"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto p-5 sm:p-6 space-y-5">
          {/* Deadline & Lock Notice */}
          <div
            className={`p-3.5 rounded-2xl border text-xs flex items-start gap-2.5 ${
              isLockedReadOnly
                ? 'bg-slate-50 border-slate-200 text-slate-800'
                : deadlineStatus.canSubmit
                ? deadlineStatus.isLateSubmission
                  ? 'bg-amber-50 border-amber-200 text-amber-900'
                  : 'bg-emerald-50 border-emerald-200 text-emerald-900'
                : 'bg-red-50 border-red-200 text-red-900'
            }`}
          >
            {isLockedReadOnly ? (
              <Lock className="w-4 h-4 text-slate-600 shrink-0 mt-0.5" />
            ) : deadlineStatus.canSubmit ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
            )}
            <div>
              <p className="font-bold">
                {isLockedReadOnly
                  ? `Claim Locked (${activeClaimStatus})`
                  : deadlineStatus.canSubmit
                  ? 'Submission Window Active'
                  : 'Monthly Deadline Passed'}
              </p>
              <p className="text-[11px] mt-0.5">
                {isLockedReadOnly
                  ? 'Submitted claims cannot be edited unless returned for correction by your Manager or Admin.'
                  : deadlineStatus.message}
              </p>
            </div>
          </div>

          {/* Manager / Admin Returned Comments if Returned */}
          {existingForMonth?.status === 'Returned' &&
            (existingForMonth.managerDecision?.comments ||
              existingForMonth.adminDecision?.comments) && (
              <div className="p-4 rounded-2xl bg-amber-50 border border-amber-200 text-xs space-y-1.5">
                <p className="font-extrabold text-amber-900">Returned for Correction — Comments:</p>
                {existingForMonth.managerDecision?.comments && (
                  <p className="text-amber-800">
                    <strong>Manager ({existingForMonth.managerDecision.actorName}):</strong>{' '}
                    {existingForMonth.managerDecision.comments}
                  </p>
                )}
                {existingForMonth.adminDecision?.comments && (
                  <p className="text-amber-800">
                    <strong>Admin ({existingForMonth.adminDecision.actorName}):</strong>{' '}
                    {existingForMonth.adminDecision.comments}
                  </p>
                )}
              </div>
            )}

          {uploadNotice && (
            <div className="p-3 rounded-2xl bg-amber-50 border border-amber-200 text-xs text-amber-900 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
              <span>{uploadNotice}</span>
            </div>
          )}

          {errorBanner && (
            <div className="p-3.5 rounded-2xl bg-red-50 border border-red-200 text-xs text-red-800 space-y-1.5">
              <div className="flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                <span className="font-semibold">{errorBanner}</span>
              </div>
              {validationErrorList.length > 0 && (
                <ul className="list-disc pl-6 space-y-0.5 text-[11px] text-red-700">
                  {validationErrorList.map((msg, idx) => (
                    <li key={idx}>{msg}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {/* Site Visits List */}
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h4 className="font-extrabold text-[#172033] text-sm sm:text-base">
                  Customer / Site Visits ({visits.length})
                </h4>
                <p className="text-[11px] text-[#667085]">
                  Include all visits for {claimMonthKey} (multiple visits to different or same customers allowed).
                </p>
              </div>
              {!isLockedReadOnly && (
                <button
                  type="button"
                  onClick={handleAddVisit}
                  className="px-3.5 py-2 rounded-xl text-xs font-bold text-white bg-[#123B66] hover:bg-[#1a4a7f] flex items-center gap-1.5 shadow-soft-xs"
                >
                  <Plus className="w-4 h-4 text-[#F5C542]" />
                  <span>Add Site Visit</span>
                </button>
              )}
            </div>

            {evaluated.visits.map((visit, vIdx) => (
              <div
                key={visit.id}
                className="rounded-2xl border border-[#E4EAF1] bg-[#F8FAFC] p-4 sm:p-5 space-y-4"
              >
                {/* Visit Header & Fields */}
                <div className="flex items-center justify-between pb-3 border-b border-[#E4EAF1]">
                  <span className="text-xs font-extrabold text-[#123B66] flex items-center gap-1.5">
                    <Building2 className="w-4 h-4 text-[#3D78C5]" />
                    Site Visit #{vIdx + 1}
                    {visit.customerName ? ` — ${visit.customerName}` : ''}
                  </span>
                  {!isLockedReadOnly && visits.length > 1 && (
                    <button
                      type="button"
                      onClick={() => handleRemoveVisit(visit.id)}
                      className="text-xs text-red-600 hover:underline flex items-center gap-1 font-semibold"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      Remove Visit
                    </button>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
                  <div>
                    <label className="font-bold text-[#172033] block mb-1">
                      Customer Name <span className="text-red-500">*</span>
                    </label>
                    <input
                      type="text"
                      disabled={isLockedReadOnly}
                      placeholder="e.g. Ansell Healthcare"
                      value={visit.customerName}
                      onChange={(e) =>
                        updateVisitField(visit.id, 'customerName', e.target.value)
                      }
                      className="w-full px-3 py-2 bg-white border border-[#E4EAF1] rounded-xl disabled:opacity-70"
                    />
                  </div>

                  <div>
                    <label className="font-bold text-[#172033] block mb-1">
                      Site Location <span className="text-red-500">*</span>
                    </label>
                    <div className="relative">
                      <MapPin className="w-3.5 h-3.5 text-[#667085] absolute left-3 top-2.5" />
                      <input
                        type="text"
                        disabled={isLockedReadOnly}
                        placeholder="e.g. Erode Plant / Chromepet"
                        value={visit.siteLocation}
                        onChange={(e) =>
                          updateVisitField(visit.id, 'siteLocation', e.target.value)
                        }
                        className="w-full pl-8 pr-3 py-2 bg-white border border-[#E4EAF1] rounded-xl disabled:opacity-70"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="font-bold text-[#172033] block mb-1">Travel Scope</label>
                    <select
                      disabled={isLockedReadOnly}
                      value={visit.travelScope}
                      onChange={(e) =>
                        updateVisitField(
                          visit.id,
                          'travelScope',
                          e.target.value as TravelScope
                        )
                      }
                      className="w-full px-3 py-2 bg-white border border-[#E4EAF1] rounded-xl font-semibold disabled:opacity-70"
                    >
                      <option value="Local">Local</option>
                      <option value="Outstation">Outstation</option>
                    </select>
                  </div>

                  <div>
                    <label className="font-bold text-[#172033] block mb-1">
                      Visit Start Date <span className="text-red-500">*</span>
                    </label>
                    <input
                      type="date"
                      disabled={isLockedReadOnly}
                      value={visit.startDate}
                      onChange={(e) => updateVisitField(visit.id, 'startDate', e.target.value)}
                      className="w-full px-3 py-2 bg-white border border-[#E4EAF1] rounded-xl font-mono disabled:opacity-70"
                    />
                  </div>

                  <div>
                    <label className="font-bold text-[#172033] block mb-1">
                      Visit End Date <span className="text-red-500">*</span>
                    </label>
                    <input
                      type="date"
                      disabled={isLockedReadOnly}
                      value={visit.endDate}
                      onChange={(e) => updateVisitField(visit.id, 'endDate', e.target.value)}
                      className="w-full px-3 py-2 bg-white border border-[#E4EAF1] rounded-xl font-mono disabled:opacity-70"
                    />
                  </div>

                  <div>
                    <label className="font-bold text-[#172033] block mb-1">
                      Linked Advance (Optional)
                    </label>
                    <select
                      disabled={isLockedReadOnly}
                      value={visit.advanceId || ''}
                      onChange={(e) =>
                        updateVisitField(visit.id, 'advanceId', e.target.value || undefined)
                      }
                      className="w-full px-3 py-2 bg-white border border-[#E4EAF1] rounded-xl disabled:opacity-70"
                    >
                      <option value="">Personal / Select per expense</option>
                      {myActiveAdvances.map((adv) => (
                        <option key={adv.id} value={adv.id}>
                          {adv.customerName} ({adv.siteLocation}) — Bal {formatPaiseAsINR(getAdvanceTotalsPaise(adv).outstandingPaise)}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {/* Expenses inside Visit — Compact Summary Table + One-by-One Editor */}
                <div className="space-y-3 pt-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <span className="text-xs font-bold text-[#172033]">
                        Expenses for Visit #{vIdx + 1} ({visit.expenses.length})
                      </span>
                      <span className="text-[11px] text-[#667085] ml-2">
                        Add expenses one by one using +
                      </span>
                    </div>
                    {!isLockedReadOnly && (
                      <button
                        type="button"
                        onClick={() => handleAddExpense(visit.id)}
                        className="px-3.5 py-1.5 rounded-xl text-xs font-extrabold text-white bg-[#123B66] hover:bg-[#1a4a7f] flex items-center gap-1.5 shadow-soft-xs"
                      >
                        <Plus className="w-3.5 h-3.5 text-[#F5C542]" />
                        <span>+ Add Expense</span>
                      </button>
                    )}
                  </div>

                  {/* Compact Summary List of Added Expenses */}
                  {visit.expenses.length > 0 && (
                    <div className="bg-white rounded-2xl border border-[#E4EAF1] overflow-x-auto">
                      <table className="w-full text-left border-collapse text-xs min-w-[600px]">
                        <thead>
                          <tr className="border-b border-[#E4EAF1] bg-[#F8FAFC] text-[10px] font-bold uppercase tracking-wider text-[#667085]">
                            <th className="py-2 px-3">#</th>
                            <th className="py-2 px-3">Date</th>
                            <th className="py-2 px-3">Category</th>
                            <th className="py-2 px-3">Description / Km</th>
                            <th className="py-2 px-3">Amount</th>
                            <th className="py-2 px-3">Source / Receipts</th>
                            <th className="py-2 px-3 text-right">Action</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#E4EAF1]/60">
                          {visit.expenses.map((exp, eIdx) => {
                            const catLabel =
                              claimsSettings.categories.find((c) => c.key === exp.category)?.label ||
                              exp.category;
                            const isActiveRow = activeExpenseByVisit[visit.id] === exp.id;
                            return (
                              <tr
                                key={exp.id}
                                className={
                                  isActiveRow
                                    ? 'bg-[#EAF2FB]/60 font-semibold'
                                    : 'hover:bg-[#F8FAFC]'
                                }
                              >
                                <td className="py-2 px-3 font-mono font-bold text-[#123B66]">
                                  #{eIdx + 1}
                                </td>
                                <td className="py-2 px-3 font-mono text-[#667085]">
                                  {exp.date || '-'}
                                </td>
                                <td className="py-2 px-3 font-semibold text-[#172033]">
                                  {catLabel}
                                  {exp.isAboveCap && (
                                    <span className="ml-1.5 text-[9px] font-bold px-1.5 py-0.5 rounded bg-orange-100 text-orange-800">
                                      Excess
                                    </span>
                                  )}
                                </td>
                                <td className="py-2 px-3 text-[#667085] max-w-[160px] truncate">
                                  {exp.category === 'own_bike'
                                    ? `${exp.kilometres || 0} km × ${formatPaiseAsINR(ownBikeRatePerKmPaise)}`
                                    : exp.description || '—'}
                                </td>
                                <td className="py-2 px-3 font-mono font-extrabold text-[#172033]">
                                  {formatPaiseAsINR(getExpenseClaimedPaise(exp))}
                                </td>
                                <td className="py-2 px-3 text-[11px]">
                                  <span className="font-semibold text-[#123B66]">
                                    {exp.paymentSource === 'advance' ? 'Advance' : 'Personal'}
                                  </span>
                                  {exp.category !== 'own_bike' && (
                                    <span className="text-[#667085] ml-1.5">
                                      • {exp.receipts?.length || 0} file(s)
                                    </span>
                                  )}
                                </td>
                                <td className="py-2 px-3 text-right whitespace-nowrap space-x-1.5">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setActiveExpenseByVisit((prev) => ({
                                        ...prev,
                                        [visit.id]: isActiveRow ? null : exp.id,
                                      }))
                                    }
                                    className="px-2.5 py-1 rounded-lg text-[11px] font-bold text-[#123B66] bg-[#EAF2FB] hover:bg-[#d7e8fb] inline-flex items-center gap-1"
                                  >
                                    <Edit2 className="w-3 h-3" />
                                    <span>
                                      {isActiveRow
                                        ? 'Close'
                                        : isLockedReadOnly
                                        ? 'View'
                                        : 'Edit'}
                                    </span>
                                  </button>
                                  {!isLockedReadOnly && visit.expenses.length > 1 && (
                                    <button
                                      type="button"
                                      onClick={() => handleRemoveExpense(visit.id, exp.id)}
                                      className="p-1 text-red-500 hover:bg-red-50 rounded-lg align-middle"
                                      title="Delete expense"
                                    >
                                      <Trash2 className="w-3.5 h-3.5" />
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

                  {/* Active One-by-One Expense Editor Card (only 1 shown at a time) */}
                  {visit.expenses
                    .map((exp, eIdx) => ({ exp, eIdx }))
                    .filter(({ exp }) => activeExpenseByVisit[visit.id] === exp.id)
                    .map(({ exp, eIdx }) => {
                      const catCfg = claimsSettings.categories.find((c) => c.key === exp.category);
                      const dailyMealInfo =
                        exp.category === 'meals' && exp.date
                          ? evaluated.dailyMealTotals[exp.date]
                          : undefined;
                      const mealNeedsReceipt =
                        dailyMealInfo &&
                        dailyMealInfo.totalPaise > mealReceiptRequiredAbovePaise;
                      const isReceiptMandatory =
                        exp.category === 'own_bike'
                          ? false
                          : exp.category === 'meals'
                          ? Boolean(mealNeedsReceipt)
                          : Boolean(catCfg?.requiresReceipt ?? true);

                      return (
                        <div
                          key={exp.id}
                          className="bg-white rounded-2xl p-4 sm:p-5 border-2 border-[#3D78C5]/40 shadow-soft-xs space-y-3 animate-fade-in"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#E4EAF1]">
                            <div className="flex items-center gap-2">
                              <span className="text-xs font-extrabold text-[#123B66] uppercase bg-[#EAF2FB] px-2.5 py-0.5 rounded-full">
                                Editing Expense #{eIdx + 1} of {visit.expenses.length}
                              </span>
                              {exp.isAboveCap && (
                                <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-orange-100 text-orange-800 border border-orange-200 flex items-center gap-1">
                                  <AlertTriangle className="w-3 h-3" />
                                  Excess Above Cap ({formatPaiseAsINR(readClaimAmountPaise(exp as Record<string, any>, 'excessPaise', 'excessAmount'))} over{' '}
                                  {formatPaiseAsINR(readClaimAmountPaise(exp as Record<string, any>, 'capLimitAppliedPaise', 'capLimitApplied'))})
                                </span>
                              )}
                            </div>
                            {!isLockedReadOnly && visit.expenses.length > 1 && (
                              <button
                                type="button"
                                onClick={() => handleRemoveExpense(visit.id, exp.id)}
                                className="p-1 text-red-500 hover:bg-red-50 rounded-lg text-xs flex items-center gap-1"
                                title="Delete expense"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                                <span>Delete</span>
                              </button>
                            )}
                          </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
                          <div>
                            <label className="font-bold text-[#172033] block mb-1">
                              Category <span className="text-red-500">*</span>
                            </label>
                            <select
                              disabled={isLockedReadOnly}
                              value={exp.category}
                              onChange={(e) =>
                                updateExpenseField(visit.id, exp.id, {
                                  category: e.target.value as ExpenseCategoryKey,
                                })
                              }
                              className="w-full px-2.5 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl font-semibold"
                            >
                              {enabledManualCategories.map((cat) => (
                                <option key={cat.key} value={cat.key}>
                                  {cat.label}
                                </option>
                              ))}
                            </select>
                          </div>

                          <div>
                            <label className="font-bold text-[#172033] block mb-1">
                              Expense Date <span className="text-red-500">*</span>
                            </label>
                            <input
                              type="date"
                              disabled={isLockedReadOnly}
                              value={exp.date}
                              onChange={(e) =>
                                updateExpenseField(visit.id, exp.id, { date: e.target.value })
                              }
                              className="w-full px-2.5 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl font-mono"
                            />
                          </div>

                          {exp.category === 'own_bike' ? (
                            <div>
                              <label className="font-bold text-[#172033] block mb-1">
                                Kilometres (₹{claimsSettings.ownBikeRatePerKm.toFixed(2)}/km) *
                              </label>
                              <div className="flex items-center gap-2">
                                <input
                                  type="number"
                                  min="0"
                                  step="0.5"
                                  disabled={isLockedReadOnly}
                                  placeholder="km"
                                  value={exp.kilometres ?? ''}
                                  onChange={(e) => {
                                    const rawKm = e.target.value.trim();
                                    const km = rawKm === '' ? 0 : Number(rawKm);
                                    if (!Number.isFinite(km) || km < 0) {
                                      setErrorBanner('Kilometres must be a valid non-negative number.');
                                      return;
                                    }
                                    setErrorBanner(null);
                                    updateExpenseField(visit.id, exp.id, {
                                      kilometres: km,
                                    });
                                  }}
                                  className="w-full px-2.5 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl font-mono font-bold"
                                />
                                <span className="text-xs font-extrabold text-[#123B66] font-mono shrink-0">
                                  = {formatPaiseAsINR(getExpenseClaimedPaise(exp))}
                                </span>
                              </div>
                            </div>
                          ) : (
                            <div>
                              <label className="font-bold text-[#172033] block mb-1">
                                Amount (₹) <span className="text-red-500">*</span>
                              </label>
                              <input
                                type="number"
                                min="0"
                                step="0.01"
                                disabled={isLockedReadOnly}
                                value={exp.claimedAmount || ''}
                                onChange={(e) => {
                                  const rawAmt = e.target.value.trim();
                                  const parsed = parseExactRupeeInputToPaise(
                                    rawAmt === '' ? '0' : rawAmt,
                                    { allowZero: true }
                                  );
                                  if (!parsed.ok) {
                                    setErrorBanner(`Expense amount: ${parsed.error}`);
                                    return;
                                  }
                                  setErrorBanner(null);
                                  updateExpenseField(visit.id, exp.id, {
                                    claimedAmount: parsed.rupees,
                                    claimedPaise: parsed.paise,
                                  });
                                }}
                                className="w-full px-2.5 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl font-mono font-bold"
                              />
                            </div>
                          )}

                          <div>
                            <label className="font-bold text-[#172033] block mb-1">
                              Payment Source
                            </label>
                            <select
                              disabled={isLockedReadOnly}
                              value={exp.paymentSource}
                              onChange={(e) => {
                                const src = e.target.value as PaymentSource;
                                updateExpenseField(visit.id, exp.id, {
                                  paymentSource: src,
                                  advanceId:
                                    src === 'advance'
                                      ? exp.advanceId || visit.advanceId || myActiveAdvances[0]?.id
                                      : undefined,
                                });
                              }}
                              className="w-full px-2.5 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl font-semibold"
                            >
                              <option value="personal">Employee Own Money</option>
                              <option value="advance">Company Advance</option>
                            </select>
                          </div>
                        </div>

                        {/* Conditional Category Rules Row */}
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                          <div>
                            <label className="font-bold text-[#172033] block mb-1">
                              Description / Notes
                            </label>
                            <input
                              type="text"
                              disabled={isLockedReadOnly}
                              placeholder={
                                exp.category === 'own_bike'
                                  ? 'Route details (no separate petrol claims allowed)'
                                  : 'Ticket details, restaurant, or expense particulars...'
                              }
                              value={exp.description}
                              onChange={(e) =>
                                updateExpenseField(visit.id, exp.id, {
                                  description: e.target.value,
                                })
                              }
                              className="w-full px-2.5 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl"
                            />
                          </div>

                          {exp.paymentSource === 'advance' && (
                            <div>
                              <label className="font-bold text-[#172033] block mb-1">
                                Select Site Advance <span className="text-red-500">*</span>
                              </label>
                              {myActiveAdvances.length > 0 ? (
                                <select
                                  disabled={isLockedReadOnly}
                                  value={exp.advanceId || ''}
                                  onChange={(e) =>
                                    updateExpenseField(visit.id, exp.id, {
                                      advanceId: e.target.value,
                                    })
                                  }
                                  className="w-full px-2.5 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl"
                                >
                                  <option value="">Choose assigned advance...</option>
                                  {myActiveAdvances.map((adv) => (
                                    <option key={adv.id} value={adv.id}>
                                      {adv.customerName} ({adv.siteLocation}) • Bal{' '}
                                      {formatPaiseAsINR(getAdvanceTotalsPaise(adv).outstandingPaise)}
                                    </option>
                                  ))}
                                </select>
                              ) : (
                                <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2">
                                  No active advances assigned to you. Switch to Employee Own Money or ask Admin to issue a Site Advance.
                                </p>
                              )}
                            </div>
                          )}

                          {exp.category === 'lodge_hotel' && (
                            <div className="sm:col-span-2 grid grid-cols-2 gap-3 bg-[#F8FAFC] p-3 rounded-xl border border-[#E4EAF1]">
                              <div>
                                <label className="font-bold text-[#172033] block mb-1">
                                  Hotel Stay Check-In Date *
                                </label>
                                <input
                                  type="date"
                                  disabled={isLockedReadOnly}
                                  value={exp.stayCheckInDate || ''}
                                  onChange={(e) =>
                                    updateExpenseField(visit.id, exp.id, {
                                      stayCheckInDate: e.target.value,
                                    })
                                  }
                                  className="w-full px-2.5 py-1.5 bg-white border border-[#E4EAF1] rounded-lg font-mono"
                                />
                              </div>
                              <div>
                                <label className="font-bold text-[#172033] block mb-1">
                                  Hotel Stay Check-Out Date *
                                </label>
                                <input
                                  type="date"
                                  disabled={isLockedReadOnly}
                                  value={exp.stayCheckOutDate || ''}
                                  onChange={(e) =>
                                    updateExpenseField(visit.id, exp.id, {
                                      stayCheckOutDate: e.target.value,
                                    })
                                  }
                                  className="w-full px-2.5 py-1.5 bg-white border border-[#E4EAF1] rounded-lg font-mono"
                                />
                              </div>
                            </div>
                          )}
                        </div>

                        {/* Combined Daily Meal Tracker Notice */}
                        {exp.category === 'meals' && dailyMealInfo && (
                          <div
                            className={`px-3 py-2 rounded-xl text-[11px] border flex items-center justify-between ${
                              mealNeedsReceipt
                                ? 'bg-amber-50 border-amber-200 text-amber-900'
                                : 'bg-[#EAF2FB] border-[#CBE0F7] text-[#123B66]'
                            }`}
                          >
                            <span>
                              Combined Meals on <strong>{exp.date}</strong> (Personal + Advance):{' '}
                              <strong className="font-mono">{formatPaiseAsINR(dailyMealInfo.totalPaise)}</strong>
                            </span>
                            <span className="font-bold">
                              {mealNeedsReceipt
                                ? `> ${formatPaiseAsINR(mealReceiptRequiredAbovePaise)} → Receipt Mandatory`
                                : `≤ ${formatPaiseAsINR(mealReceiptRequiredAbovePaise)} → Receipt Optional`}
                            </span>
                          </div>
                        )}

                        {/* Above Cap Mandatory Justification */}
                        {exp.isAboveCap && (
                          <div>
                            <label className="text-xs font-bold text-orange-800 block mb-1">
                              Mandatory Excess-Above-Cap Justification *
                            </label>
                            <input
                              type="text"
                              disabled={isLockedReadOnly}
                              placeholder="Explain why actual expense exceeded the configured cap..."
                              value={exp.excessJustification || ''}
                              onChange={(e) =>
                                updateExpenseField(visit.id, exp.id, {
                                  excessJustification: e.target.value,
                                })
                              }
                              className="w-full px-3 py-2 bg-orange-50/50 border border-orange-200 rounded-xl text-xs"
                            />
                          </div>
                        )}

                        {/* Supporting Receipts / Bills Uploader */}
                        {exp.category !== 'own_bike' && (
                          <div className="pt-2 border-t border-[#E4EAF1]/70 flex flex-wrap items-center justify-between gap-3">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-[11px] font-bold text-[#667085] flex items-center gap-1">
                                <Paperclip className="w-3.5 h-3.5" />
                                Receipts / Bills
                                {isReceiptMandatory ? (
                                  <span className="text-red-500 font-extrabold">(Mandatory)</span>
                                ) : (
                                  <span>(Optional)</span>
                                )}
                              </span>

                              {(exp.receipts || []).map((rec) => (
                                <div
                                  key={rec.id}
                                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#EAF2FB] text-[#123B66] text-[11px] font-semibold border border-[#CBE0F7]"
                                >
                                  <FileText className="w-3 h-3" />
                                  <a
                                    href={rec.downloadUrl}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="hover:underline truncate max-w-[140px] flex items-center gap-1"
                                  >
                                    {rec.fileName}
                                    <ExternalLink className="w-2.5 h-2.5" />
                                  </a>
                                  {!isLockedReadOnly && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        handleRemoveReceipt(visit.id, exp.id, rec.id)
                                      }
                                      className="text-red-600 hover:text-red-800"
                                    >
                                      <X className="w-3 h-3" />
                                    </button>
                                  )}
                                </div>
                              ))}
                            </div>

                            {!isLockedReadOnly && (
                              <label className="cursor-pointer px-3 py-1.5 rounded-xl bg-[#F8FAFC] hover:bg-[#EAF2FB] border border-[#E4EAF1] text-xs font-bold text-[#123B66] flex items-center gap-1.5">
                                <Upload className="w-3.5 h-3.5 text-[#3D78C5]" />
                                <span>
                                  {uploadingExpenseId === exp.id
                                    ? 'Uploading...'
                                    : 'Upload Receipt'}
                                </span>
                                <input
                                  type="file"
                                  accept=".jpg,.jpeg,.png,.webp,.pdf,image/jpeg,image/png,image/webp,application/pdf"
                                  disabled={uploadingExpenseId === exp.id}
                                  onChange={(e) => {
                                    void handleUploadReceipt(visit.id, exp.id, e.target.files);
                                    e.target.value = '';
                                  }}
                                  className="hidden"
                                />
                              </label>
                            )}
                          </div>
                        )}

                        {/* One-by-One Expense Footer Controls */}
                        <div className="pt-3 border-t border-[#E4EAF1] flex flex-wrap items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() =>
                              setActiveExpenseByVisit((prev) => ({ ...prev, [visit.id]: null }))
                            }
                            className="px-3.5 py-2 rounded-xl text-xs font-bold text-[#123B66] bg-[#F8FAFC] hover:bg-[#EAF2FB] border border-[#E4EAF1] flex items-center gap-1.5"
                          >
                            <Check className="w-3.5 h-3.5 text-emerald-600" />
                            <span>Done / Collapse</span>
                          </button>
                          {!isLockedReadOnly && (
                            <button
                              type="button"
                              onClick={() => handleAddExpense(visit.id)}
                              className="px-4 py-2 rounded-xl text-xs font-extrabold text-white bg-[#123B66] hover:bg-[#1a4a7f] flex items-center gap-1.5 shadow-soft-xs"
                            >
                              <Plus className="w-4 h-4 text-[#F5C542]" />
                              <span>+ Save & Add Next Expense</span>
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}

                  {/* Quick '+' trigger below summary list when no expense form is open */}
                  {!isLockedReadOnly && !activeExpenseByVisit[visit.id] && (
                    <button
                      type="button"
                      onClick={() => handleAddExpense(visit.id)}
                      className="w-full py-2.5 rounded-2xl border-2 border-dashed border-[#CBE0F7] bg-white hover:bg-[#EAF2FB]/60 text-xs font-extrabold text-[#123B66] flex items-center justify-center gap-1.5 transition-colors"
                    >
                      <Plus className="w-4 h-4 text-[#3D78C5]" />
                      <span>+ Add Another Expense (#{visit.expenses.length + 1})</span>
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Sticky Summary Footer */}
        <div className="p-5 sm:p-6 border-t border-[#E4EAF1] bg-[#F8FAFC] flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-4 text-xs">
            <div>
              <span className="text-[#667085] block text-[11px]">Total Claimed</span>
              <span className="text-lg font-extrabold text-[#123B66] font-mono">
                {formatPaiseAsINR(evaluated.totalClaimedPaise)}
              </span>
            </div>
            <div className="h-8 w-px bg-[#E4EAF1]" />
            <div>
              <span className="text-[#667085] block text-[11px]">Personal Money</span>
              <span className="text-sm font-extrabold text-emerald-700 font-mono">
                {formatPaiseAsINR(evaluated.personalClaimedPaise)}
              </span>
            </div>
            <div>
              <span className="text-[#667085] block text-[11px]">Company Advance</span>
              <span className="text-sm font-extrabold text-indigo-700 font-mono">
                {formatPaiseAsINR(evaluated.advanceClaimedPaise)}
              </span>
            </div>
            {evaluated.hasExcessClaims && (
              <span className="text-[11px] font-bold px-2.5 py-1 rounded-full bg-orange-100 text-orange-800 border border-orange-200">
                Contains Excess-Cap Claim(s)
              </span>
            )}
          </div>

          <div className="flex items-center gap-2.5 self-end lg:self-auto">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2.5 rounded-xl text-xs font-bold text-[#667085] hover:bg-white border border-transparent hover:border-[#E4EAF1]"
            >
              Close
            </button>

            {!isLockedReadOnly && (
              <>
                <button
                  type="button"
                  disabled={isProcessing}
                  onClick={handleSaveDraft}
                  className="px-4 py-2.5 rounded-xl text-xs font-bold text-[#123B66] bg-white hover:bg-[#EAF2FB] border border-[#E4EAF1] flex items-center gap-1.5 disabled:opacity-60"
                >
                  <Save className="w-4 h-4 text-[#3D78C5]" />
                  <span>Save Draft</span>
                </button>

                <button
                  type="button"
                  disabled={isProcessing}
                  onClick={handleSubmit}
                  className="px-5 py-2.5 rounded-xl text-xs font-extrabold text-white bg-[#123B66] hover:bg-[#1a4a7f] shadow-soft-xs flex items-center gap-1.5 disabled:opacity-60"
                >
                  <Send className="w-4 h-4 text-[#F5C542]" />
                  <span>
                    {existingForMonth?.status === 'Returned'
                      ? 'Resubmit Claim'
                      : 'Submit Monthly Claim'}
                  </span>
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
    </ModalPortal>
  );
};
