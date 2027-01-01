import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ModalPortal } from '../ui';
import {
  X,
  CheckCircle2,
  XCircle,
  RotateCcw,
  Edit3,
  History,
  FileText,
  ExternalLink,
  AlertTriangle,
  MapPin,
  ShieldCheck,
  Clock,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useClaims } from '../../context/ClaimsContext';
import { formatPaiseAsINR, fromPaise } from '../../utils/claimsCurrency';
import {
  getClaimTotalsPaise,
  getExpenseApprovedPaise,
  getExpenseClaimedPaise,
  getSiteAllowancePaise,
  isAdvanceFundedExpense,
  parseExactRupeeInputToPaise,
  readClaimAmountPaise,
} from '../../utils/claimsMoneyHelpers';
import { ClaimAuditLog, ClaimRevision, MonthlyClaim } from '../../types/claims';

interface ClaimReviewAndHistoryModalProps {
  claim: MonthlyClaim;
  portalMode: 'employee' | 'manager' | 'admin';
  initialTab?: 'review' | 'history';
  onClose: () => void;
}

const formatIstTimestamp = (isoStr?: string): string => {
  if (!isoStr) return '—';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return isoStr;
  return `${d.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  })} IST`;
};

export const ClaimReviewAndHistoryModal: React.FC<ClaimReviewAndHistoryModalProps> = ({
  claim: initialClaim,
  portalMode,
  initialTab = 'review',
  onClose,
}) => {
  const { user, role } = useAuth();
  const {
    claims,
    getClaimRevisions,
    getClaimAuditLogs,
    reviewClaim,
    adjustOrRejectSiteAllowance,
  } = useClaims();

  // Keep synced with live Firestore updates
  const claim = useMemo(
    () => claims.find((c) => c.id === initialClaim.id) || initialClaim,
    [claims, initialClaim]
  );

  const [activeTab, setActiveTab] = useState<'review' | 'history'>(initialTab);
  const [revisions, setRevisions] = useState<ClaimRevision[]>([]);
  const [auditLogs, setAuditLogs] = useState<ClaimAuditLog[]>([]);
  const [isLoadingHistory, setIsLoadingHistory] = useState(true);
  const [expandedRev, setExpandedRev] = useState<number | null>(null);

  const [comments, setComments] = useState('');
  const [reductionReason, setReductionReason] = useState('');
  const [expenseEdits, setExpenseEdits] = useState<
    Record<string, { approvedAmount: number; approvedPaise: number; rawInput: string; reductionReason: string }>
  >(() => {
    const init: Record<
      string,
      { approvedAmount: number; approvedPaise: number; rawInput: string; reductionReason: string }
    > = {};
    (initialClaim.visits || []).forEach((v) => {
      (v.expenses || []).forEach((e) => {
        const initialPaise =
          e.approvedPaise !== undefined || e.approvedAmount !== undefined
            ? getExpenseApprovedPaise(e, initialClaim.status)
            : getExpenseClaimedPaise(e);
        const rupees = fromPaise(initialPaise);
        init[e.id] = {
          approvedAmount: rupees,
          approvedPaise: initialPaise,
          rawInput: String(rupees),
          reductionReason: e.adminReductionReason || '',
        };
      });
    });
    return init;
  });

  const [saEditAmount, setSaEditAmount] = useState<string>(() =>
    String(
      fromPaise(claim.siteAllowance ? getSiteAllowancePaise(claim.siteAllowance).approvedPaise : 0)
    )
  );
  const [saReason, setSaReason] = useState('');

  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [successBanner, setSuccessBanner] = useState<string | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const isProcessingRef = useRef(false);

  const currentEmpId = user?.employeeId || '';
  const isSelf = claim.employeeId.toLowerCase() === currentEmpId.toLowerCase();
  const claimTotals = useMemo(() => getClaimTotalsPaise(claim), [claim]);
  const isPaidStarted = claimTotals.totalPaidPaise > 0;

  const canManagerReview =
    portalMode === 'manager' &&
    role === 'manager' &&
    claim.status === 'Submitted' &&
    !isSelf;

  const canAdminEditBeforePayment =
    portalMode === 'admin' &&
    role === 'admin' &&
    !isSelf &&
    !isPaidStarted &&
    ['Manager Approved', 'Pending Admin Review', 'Approved', 'Partially Approved', 'Awaiting Payment'].includes(
      claim.status
    );

  const canAdminApprove =
    portalMode === 'admin' &&
    role === 'admin' &&
    !isSelf &&
    !isPaidStarted &&
    ['Manager Approved', 'Pending Admin Review'].includes(claim.status);

  const canAdminReturnOrReject =
    portalMode === 'admin' &&
    role === 'admin' &&
    !isSelf &&
    !isPaidStarted &&
    ['Submitted', 'Manager Approved', 'Pending Admin Review', 'Approved', 'Partially Approved', 'Awaiting Payment'].includes(claim.status);

  const canAdminAdjustSiteAllowance =
    portalMode === 'admin' &&
    role === 'admin' &&
    !isPaidStarted &&
    Boolean(claim.siteAllowance) &&
    claim.status !== 'Paid' &&
    claim.status !== 'Partially Paid' &&
    claim.status !== 'Rejected';

  const loadHistory = async () => {
    setIsLoadingHistory(true);
    try {
      const [revs, logs] = await Promise.all([
        getClaimRevisions(claim.id),
        getClaimAuditLogs(claim.id),
      ]);
      setRevisions(revs);
      setAuditLogs(logs);
    } catch (err: any) {
      console.warn('Could not load claim history:', err);
    } finally {
      setIsLoadingHistory(false);
    }
  };

  useEffect(() => {
    void loadHistory();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [claim.id, claim.currentVersion, claim.updatedAt]);

  const draftApprovedTotals = useMemo(() => {
    let expPersonalApprovedPaise = 0;
    let expAdvanceApprovedPaise = 0;
    let expClaimedPaise = 0;
    (claim.visits || []).forEach((v) => {
      (v.expenses || []).forEach((e) => {
        const claimedPaise = getExpenseClaimedPaise(e);
        expClaimedPaise += claimedPaise;
        const edited = expenseEdits[e.id];
        const amtPaise = edited
          ? edited.approvedPaise
          : e.approvedPaise !== undefined || e.approvedAmount !== undefined
            ? getExpenseApprovedPaise(e, claim.status)
            : claimedPaise;
        if (isAdvanceFundedExpense(e)) {
          expAdvanceApprovedPaise += amtPaise;
        } else {
          expPersonalApprovedPaise += amtPaise;
        }
      });
    });
    const saInfo = getSiteAllowancePaise(claim.siteAllowance);
    const saApprovedPaise = saInfo.isActive ? saInfo.approvedPaise : 0;
    const saGeneratedPaise = saInfo.generatedPaise;
    const grossApprovedPaise = expPersonalApprovedPaise + expAdvanceApprovedPaise + saApprovedPaise;
    const cashPayablePaise = expPersonalApprovedPaise + saApprovedPaise;
    return {
      originalTotalPaise: expClaimedPaise + saGeneratedPaise,
      proposedApprovedTotalPaise: grossApprovedPaise,
      proposedCashPayablePaise: cashPayablePaise,
      proposedAdvanceSettledPaise: expAdvanceApprovedPaise,
      originalTotal: fromPaise(expClaimedPaise + saGeneratedPaise),
      proposedApprovedTotal: fromPaise(grossApprovedPaise),
      proposedCashPayable: fromPaise(cashPayablePaise),
      proposedAdvanceSettled: fromPaise(expAdvanceApprovedPaise),
      hasReduction: grossApprovedPaise < expClaimedPaise + saGeneratedPaise,
    };
  }, [claim.visits, claim.siteAllowance, claim.status, expenseEdits]);

  const runReviewAction = async (
    action:
      | 'manager_approve'
      | 'manager_reject'
      | 'manager_return'
      | 'admin_edit'
      | 'admin_approve'
      | 'admin_partial_approve'
      | 'admin_reject'
      | 'admin_return'
  ) => {
    if (isProcessingRef.current || isProcessing) return;
    setErrorBanner(null);
    setSuccessBanner(null);

    const isAdminAmountsAction = action === 'admin_edit' || action === 'admin_partial_approve' || action === 'admin_approve';
    const editsList: Array<{
      expenseId: string;
      approvedAmount: number;
      approvedPaise: number;
      reductionReason?: string;
    }> = [];
    if (isAdminAmountsAction) {
      for (const [expenseId, val] of Object.entries(expenseEdits)) {
        const parsed = parseExactRupeeInputToPaise(val.rawInput.trim() === '' ? '0' : val.rawInput, {
          allowZero: true,
        });
        if (!parsed.ok) {
          setErrorBanner(`Invalid approved amount: ${parsed.error}`);
          return;
        }
        editsList.push({
          expenseId,
          approvedAmount: parsed.rupees,
          approvedPaise: parsed.paise,
          reductionReason: val.reductionReason?.trim() || undefined,
        });
      }
    }

    isProcessingRef.current = true;
    setIsProcessing(true);
    try {
      await reviewClaim({
        claimId: claim.id,
        action,
        comments: comments.trim() || undefined,
        reductionReason: reductionReason.trim() || undefined,
        expenseEdits: isAdminAmountsAction ? editsList : undefined,
      });
      await loadHistory();
      setSuccessBanner(`Action "${action.replace(/_/g, ' ')}" completed and logged.`);
      if (action !== 'admin_edit') {
        setComments('');
        setReductionReason('');
      }
    } catch (err: any) {
      setErrorBanner(err?.message || 'Review action failed.');
    } finally {
      isProcessingRef.current = false;
      setIsProcessing(false);
    }
  };

  const handleSiteAllowanceAction = async (saAction: 'adjust' | 'reject') => {
    if (isProcessingRef.current || isProcessing) return;
    setErrorBanner(null);
    setSuccessBanner(null);

    let approvedAmount = 0;
    let approvedPaise = 0;
    if (saAction === 'adjust') {
      const parsed = parseExactRupeeInputToPaise(saEditAmount, { allowZero: true });
      if (!parsed.ok) {
        setErrorBanner(`Invalid Site Allowance amount: ${parsed.error}`);
        return;
      }
      approvedAmount = parsed.rupees;
      approvedPaise = parsed.paise;
    }

    isProcessingRef.current = true;
    setIsProcessing(true);
    try {
      await adjustOrRejectSiteAllowance({
        action: saAction,
        claimId: claim.id,
        approvedAmount,
        approvedPaise,
        reason: saReason.trim(),
      });
      await loadHistory();
      setSaReason('');
      setSuccessBanner(
        saAction === 'reject'
          ? 'Site Allowance rejected and recorded in audit history.'
          : 'Site Allowance amount updated and recorded in audit history.'
      );
    } catch (err: any) {
      setErrorBanner(err?.message || 'Failed to update Site Allowance.');
    } finally {
      isProcessingRef.current = false;
      setIsProcessing(false);
    }
  };

  return (
    <ModalPortal>
    <div className="fixed inset-0 z-[60] bg-black/55 backdrop-blur-sm flex items-center justify-center p-2 sm:p-4 overflow-y-auto animate-fade-in">
      <div className="bg-white rounded-3xl max-w-5xl w-full border border-[#E4EAF1] shadow-soft-2xl flex flex-col max-h-[92vh] overflow-hidden">
        {/* Header */}
        <div className="p-5 sm:p-6 border-b border-[#E4EAF1] bg-[#F8FAFC] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] font-bold uppercase tracking-wider px-2.5 py-0.5 rounded-full bg-[#123B66] text-white">
                {claim.claimMonthKey} • Rev v{claim.currentVersion || 0}
              </span>
              <span className="text-[11px] font-bold px-2.5 py-0.5 rounded-full bg-[#EAF2FB] text-[#123B66] border border-[#CBE0F7]">
                Status: {claim.status}
              </span>
              {claim.isLateSubmission && (
                <span className="text-[11px] font-bold px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-800 border border-amber-200">
                  Late Exception
                </span>
              )}
            </div>
            <h3 className="text-lg sm:text-xl font-extrabold text-[#172033] mt-1.5">
              {claim.employeeName} ({claim.employeeId}) — Monthly Claim Inspection
            </h3>
            <p className="text-xs text-[#667085]">
              {claim.department} • {claim.designation} • Claimed:{' '}
              <strong className="font-mono text-[#123B66]">{formatPaiseAsINR(claimTotals.totalClaimedPaise)}</strong>
              {claimTotals.totalApprovedPaise > 0 && (
                <>
                  {' '}
                  • Approved:{' '}
                  <strong className="font-mono text-emerald-700">{formatPaiseAsINR(claimTotals.totalApprovedPaise)}</strong>
                </>
              )}
            </p>
          </div>

          <div className="flex items-center gap-2 self-start sm:self-auto">
            <div className="inline-flex rounded-xl bg-white p-1 border border-[#E4EAF1]">
              <button
                type="button"
                onClick={() => setActiveTab('review')}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-colors ${
                  activeTab === 'review' ? 'bg-[#123B66] text-white' : 'text-[#667085] hover:text-[#172033]'
                }`}
              >
                <FileText className="w-3.5 h-3.5" />
                <span>Review & Items</span>
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('history')}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-colors ${
                  activeTab === 'history' ? 'bg-[#123B66] text-white' : 'text-[#667085] hover:text-[#172033]'
                }`}
              >
                <History className="w-3.5 h-3.5" />
                <span>Revisions & Audit ({auditLogs.length})</span>
              </button>
            </div>

            <button
              type="button"
              onClick={onClose}
              className="p-2 rounded-xl hover:bg-white border border-transparent hover:border-[#E4EAF1] text-[#667085]"
              aria-label="Close modal"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 sm:p-6 space-y-5">
          {errorBanner && (
            <div className="p-3.5 rounded-2xl bg-red-50 border border-red-200 text-xs text-red-800 flex items-center gap-2 font-semibold">
              <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
              <span>{errorBanner}</span>
            </div>
          )}

          {successBanner && (
            <div className="p-3.5 rounded-2xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-800 flex items-center gap-2 font-semibold">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              <span>{successBanner}</span>
            </div>
          )}

          {activeTab === 'review' ? (
            <div className="space-y-5">
              {/* Separate Manager & Admin Decision Comments */}
              {(claim.managerDecision || claim.adminDecision) && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                  {claim.managerDecision && (
                    <div className="p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] space-y-1">
                      <span className="text-[10px] font-extrabold uppercase tracking-wider text-[#3D78C5]">
                        Manager Review Decision
                      </span>
                      <p className="font-bold text-[#172033]">
                        {claim.managerDecision.decision} by {claim.managerDecision.actorName} ({claim.managerDecision.actorId})
                      </p>
                      <p className="text-[#667085]">{claim.managerDecision.comments}</p>
                      <p className="text-[10px] text-[#667085] font-mono">
                        {formatIstTimestamp(claim.managerDecision.decidedAt)}
                      </p>
                    </div>
                  )}

                  {claim.adminDecision && (
                    <div className="p-4 rounded-2xl bg-[#EAF2FB]/60 border border-[#CBE0F7] space-y-1">
                      <span className="text-[10px] font-extrabold uppercase tracking-wider text-[#123B66]">
                        Admin Final Decision
                      </span>
                      <p className="font-bold text-[#172033]">
                        {claim.adminDecision.decision} by {claim.adminDecision.actorName} ({claim.adminDecision.actorId})
                      </p>
                      <p className="text-[#667085]">{claim.adminDecision.comments}</p>
                      {claim.adminDecision.reductionReason && (
                        <p className="text-orange-800 font-semibold">
                          Partial/Edit Reason: {claim.adminDecision.reductionReason}
                        </p>
                      )}
                      <p className="text-[10px] text-[#667085] font-mono">
                        {formatIstTimestamp(claim.adminDecision.decidedAt)}
                      </p>
                    </div>
                  )}
                </div>
              )}

              {/* Automatic Site Allowance Card */}
              {claim.siteAllowance && (
                <div className="p-4 rounded-2xl bg-[#EAF2FB]/70 border border-[#CBE0F7] space-y-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <MapPin className="w-4 h-4 text-[#123B66]" />
                      <span className="font-extrabold text-[#123B66] text-sm">
                        Automatic Monthly Site Allowance ({claim.siteAllowance.status})
                      </span>
                    </div>
                    <div className="font-mono text-right">
                      <span className="text-[#667085] mr-3">
                        {claim.siteAllowance.eligiblePresentDays} onsite day(s) × {formatPaiseAsINR(getSiteAllowancePaise(claim.siteAllowance).dailyRatePaise)}/day
                      </span>
                      <span className="font-extrabold text-[#123B66]">
                        Generated: {formatPaiseAsINR(getSiteAllowancePaise(claim.siteAllowance).generatedPaise)} • Approved:{' '}
                        <span className={claim.siteAllowance.status === 'Rejected' ? 'text-red-700' : 'text-emerald-700'}>
                          {formatPaiseAsINR(getSiteAllowancePaise(claim.siteAllowance).approvedPaise)}
                        </span>
                      </span>
                    </div>
                  </div>

                  <div className="text-[11px] text-[#172033] bg-white/80 rounded-xl p-2.5 border border-[#CBE0F7]/70">
                    <span className="font-bold text-[#667085] uppercase tracking-wider block mb-0.5">
                      Verified Onsite Attendance Source Dates:
                    </span>
                    <span className="font-mono">
                      {(claim.siteAllowance.eligibleDates || []).length > 0
                        ? claim.siteAllowance.eligibleDates.join(', ')
                        : 'No qualifying onsite attendance dates found'}
                    </span>
                    {claim.siteAllowance.adminRemarks && (
                      <p className="text-amber-800 font-semibold mt-1">
                        Admin Note: {claim.siteAllowance.adminRemarks}
                      </p>
                    )}
                  </div>

                  {canAdminAdjustSiteAllowance && (
                    <div className="pt-2 border-t border-[#CBE0F7] flex flex-col sm:flex-row sm:items-end gap-2.5">
                      <div>
                        <label className="text-[10px] font-bold uppercase text-[#667085] block mb-1">
                          Edit Approved Allowance (₹)
                        </label>
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          value={saEditAmount}
                          onChange={(e) => setSaEditAmount(e.target.value)}
                          className="w-32 px-3 py-1.5 bg-white border border-[#CBE0F7] rounded-xl font-mono font-bold"
                        />
                      </div>
                      <div className="flex-1">
                        <label className="text-[10px] font-bold uppercase text-[#667085] block mb-1">
                          Mandatory Adjustment / Rejection Reason *
                        </label>
                        <input
                          type="text"
                          placeholder="Explain site allowance edit or rejection..."
                          value={saReason}
                          onChange={(e) => setSaReason(e.target.value)}
                          className="w-full px-3 py-1.5 bg-white border border-[#CBE0F7] rounded-xl"
                        />
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          disabled={isProcessing}
                          onClick={() => handleSiteAllowanceAction('adjust')}
                          className="px-3 py-1.5 rounded-xl font-bold text-white bg-[#123B66] hover:bg-[#1a4a7f] disabled:opacity-50"
                        >
                          Save Allowance Edit
                        </button>
                        <button
                          type="button"
                          disabled={isProcessing}
                          onClick={() => handleSiteAllowanceAction('reject')}
                          className="px-3 py-1.5 rounded-xl font-bold text-red-700 bg-red-50 hover:bg-red-100 border border-red-200 disabled:opacity-50"
                        >
                          Reject Allowance
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Visits & Expenses */}
              {(claim.visits || []).map((visit, vIdx) => (
                <div key={visit.id} className="rounded-2xl border border-[#E4EAF1] overflow-hidden">
                  <div className="px-4 py-3 bg-[#F8FAFC] border-b border-[#E4EAF1] flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div>
                      <span className="font-extrabold text-[#123B66]">
                        Visit #{vIdx + 1}: {visit.customerName}
                      </span>
                      <span className="text-[#667085] ml-2">• {visit.siteLocation}</span>
                    </div>
                    <span className="font-mono text-[11px] font-bold text-[#667085]">
                      {visit.travelScope} • {visit.startDate} to {visit.endDate}
                    </span>
                  </div>

                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse text-xs min-w-[680px]">
                      <thead>
                        <tr className="border-b border-[#E4EAF1] text-[10px] font-bold uppercase text-[#667085] bg-white">
                          <th className="py-2.5 px-3">Date & Category</th>
                          <th className="py-2.5 px-3">Details & Receipts</th>
                          <th className="py-2.5 px-3">Claimed</th>
                          <th className="py-2.5 px-3">Approved Amount</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#E4EAF1]/70">
                        {(visit.expenses || []).map((exp) => {
                          const editState = expenseEdits[exp.id];
                          return (
                            <tr key={exp.id} className="bg-white">
                              <td className="py-2.5 px-3">
                                <span className="font-mono font-bold text-[#123B66] block">{exp.date}</span>
                                <span className="font-semibold text-[#172033]">{exp.category}</span>
                                <span className="text-[10px] text-[#667085] block">
                                  {exp.paymentSource === 'advance' ? `Advance (${exp.advanceId || ''})` : 'Personal Funds'}
                                </span>
                              </td>
                              <td className="py-2.5 px-3 space-y-1">
                                <p className="text-[#172033]">
                                  {exp.description || (exp.kilometres ? `${exp.kilometres} km @ ₹${exp.ratePerKm}/km` : '—')}
                                </p>
                                {exp.isAboveCap && (
                                  <p className="text-[11px] text-orange-800 font-semibold">
                                    Above cap ({formatPaiseAsINR(readClaimAmountPaise(exp as Record<string, any>, 'excessPaise', 'excessAmount'))} excess): {exp.excessJustification}
                                  </p>
                                )}
                                {exp.adminReductionReason && (
                                  <p className="text-[11px] text-blue-800 font-semibold">
                                    Admin Edit Note: {exp.adminReductionReason}
                                  </p>
                                )}
                                <div className="flex flex-wrap gap-1.5">
                                  {(exp.receipts || []).map((rec) => (
                                    <a
                                      key={rec.id}
                                      href={rec.downloadUrl}
                                      target="_blank"
                                      rel="noreferrer"
                                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#EAF2FB] text-[#123B66] text-[10px] font-bold hover:underline"
                                    >
                                      <span>{rec.fileName}</span>
                                      <ExternalLink className="w-2.5 h-2.5" />
                                    </a>
                                  ))}
                                </div>
                              </td>
                              <td className="py-2.5 px-3 font-mono font-bold text-[#172033]">
                                {formatPaiseAsINR(getExpenseClaimedPaise(exp))}
                              </td>
                              <td className="py-2.5 px-3">
                                {canAdminEditBeforePayment && editState ? (
                                  <div className="space-y-1.5">
                                    <input
                                      type="number"
                                      min="0"
                                      step="0.01"
                                      value={editState.rawInput}
                                      onChange={(e) => {
                                        const rawVal = e.target.value;
                                        const parsed = parseExactRupeeInputToPaise(
                                          rawVal.trim() === '' ? '0' : rawVal,
                                          { allowZero: true }
                                        );
                                        if (!parsed.ok) {
                                          setErrorBanner(`Expense ${exp.description || exp.category}: ${parsed.error}`);
                                        } else {
                                          setErrorBanner(null);
                                        }
                                        setExpenseEdits((prev) => ({
                                          ...prev,
                                          [exp.id]: {
                                            ...prev[exp.id],
                                            rawInput: rawVal,
                                            approvedAmount: parsed.ok ? parsed.rupees : prev[exp.id].approvedAmount,
                                            approvedPaise: parsed.ok ? parsed.paise : prev[exp.id].approvedPaise,
                                          },
                                        }));
                                      }}
                                      className="w-28 px-2.5 py-1 bg-[#F8FAFC] border border-[#E4EAF1] rounded-lg font-mono font-bold text-[#123B66]"
                                    />
                                    <input
                                      type="text"
                                      placeholder="Item reason if reduced"
                                      value={editState.reductionReason}
                                      onChange={(e) =>
                                        setExpenseEdits((prev) => ({
                                          ...prev,
                                          [exp.id]: {
                                            ...prev[exp.id],
                                            reductionReason: e.target.value,
                                          },
                                        }))
                                      }
                                      className="w-full px-2 py-1 bg-[#F8FAFC] border border-[#E4EAF1] rounded-lg text-[11px]"
                                    />
                                  </div>
                                ) : (
                                  <span className="font-mono font-bold text-emerald-700">
                                    {exp.approvedPaise !== undefined || (exp.approvedAmount !== undefined && exp.approvedAmount !== null)
                                      ? formatPaiseAsINR(getExpenseApprovedPaise(exp, claim.status))
                                      : 'Pending'}
                                  </span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              ))}

              {/* Manager Review Panel */}
              {canManagerReview && (
                <div className="p-5 rounded-2xl bg-[#F8FAFC] border border-[#CBE0F7] space-y-3 text-xs">
                  <div className="flex items-center gap-2 font-extrabold text-[#123B66] text-sm">
                    <ShieldCheck className="w-4 h-4 text-[#3D78C5]" />
                    <span>Reporting Manager Review (Amounts Read-Only)</span>
                  </div>
                  <textarea
                    rows={2}
                    placeholder="Enter review comments (mandatory when Returning or Rejecting)..."
                    value={comments}
                    onChange={(e) => setComments(e.target.value)}
                    className="w-full px-3.5 py-2.5 bg-white border border-[#E4EAF1] rounded-xl text-xs"
                  />
                  <div className="flex flex-wrap items-center gap-2.5">
                    <button
                      type="button"
                      disabled={isProcessing}
                      onClick={() => runReviewAction('manager_approve')}
                      className="px-4 py-2 rounded-xl font-bold text-white bg-emerald-600 hover:bg-emerald-700 flex items-center gap-1.5 disabled:opacity-50"
                    >
                      <CheckCircle2 className="w-4 h-4" />
                      <span>Approve Claim</span>
                    </button>
                    <button
                      type="button"
                      disabled={isProcessing}
                      onClick={() => runReviewAction('manager_return')}
                      className="px-4 py-2 rounded-xl font-bold text-orange-800 bg-orange-50 hover:bg-orange-100 border border-orange-200 flex items-center gap-1.5 disabled:opacity-50"
                    >
                      <RotateCcw className="w-4 h-4" />
                      <span>Return for Correction</span>
                    </button>
                    <button
                      type="button"
                      disabled={isProcessing}
                      onClick={() => runReviewAction('manager_reject')}
                      className="px-4 py-2 rounded-xl font-bold text-red-700 bg-red-50 hover:bg-red-100 border border-red-200 flex items-center gap-1.5 disabled:opacity-50"
                    >
                      <XCircle className="w-4 h-4" />
                      <span>Reject Claim</span>
                    </button>
                  </div>
                </div>
              )}

              {/* Admin Review Panel */}
              {(canAdminEditBeforePayment || canAdminApprove || canAdminReturnOrReject) && (
                <div className="p-5 rounded-2xl bg-[#EAF2FB]/50 border border-[#CBE0F7] space-y-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 font-extrabold text-[#123B66] text-sm">
                      <ShieldCheck className="w-4 h-4 text-[#3D78C5]" />
                      <span>Company Admin Final Review & Approval</span>
                    </div>
                    <div className="font-mono font-bold text-[#172033]">
                      Original: {formatPaiseAsINR(draftApprovedTotals.originalTotalPaise)} → Gross Approved:{' '}
                      <span className="text-[#123B66]">{formatPaiseAsINR(draftApprovedTotals.proposedApprovedTotalPaise)}</span>
                      <span className="block text-[11px] font-semibold text-[#667085]">
                        Cash Payable: <strong className="text-emerald-700">{formatPaiseAsINR(draftApprovedTotals.proposedCashPayablePaise)}</strong>
                        {draftApprovedTotals.proposedAdvanceSettledPaise > 0 && (
                          <> • Settled via Advance: <strong className="text-indigo-700">{formatPaiseAsINR(draftApprovedTotals.proposedAdvanceSettledPaise)}</strong></>
                        )}
                      </span>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="font-bold text-[#172033] block mb-1">
                        Admin Comments (Mandatory for Return / Reject)
                      </label>
                      <input
                        type="text"
                        placeholder="Final approval comments or instructions..."
                        value={comments}
                        onChange={(e) => setComments(e.target.value)}
                        className="w-full px-3 py-2 bg-white border border-[#E4EAF1] rounded-xl"
                      />
                    </div>
                    <div>
                      <label className="font-bold text-[#172033] block mb-1">
                        Reduction / Partial Approval Reason{' '}
                        {draftApprovedTotals.hasReduction && <span className="text-red-600">*</span>}
                      </label>
                      <input
                        type="text"
                        placeholder="Mandatory whenever approved amount is reduced..."
                        value={reductionReason}
                        onChange={(e) => setReductionReason(e.target.value)}
                        className="w-full px-3 py-2 bg-white border border-[#E4EAF1] rounded-xl"
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2.5 pt-1">
                    {canAdminEditBeforePayment && (
                      <button
                        type="button"
                        disabled={isProcessing}
                        onClick={() => runReviewAction('admin_edit')}
                        className="px-4 py-2 rounded-xl font-bold text-[#123B66] bg-white hover:bg-[#EAF2FB] border border-[#CBE0F7] flex items-center gap-1.5 disabled:opacity-50"
                      >
                        <Edit3 className="w-4 h-4" />
                        <span>Save Edited Amounts</span>
                      </button>
                    )}

                    {canAdminApprove && !draftApprovedTotals.hasReduction && (
                      <button
                        type="button"
                        disabled={isProcessing}
                        onClick={() => runReviewAction('admin_approve')}
                        className="px-4 py-2 rounded-xl font-bold text-white bg-emerald-600 hover:bg-emerald-700 flex items-center gap-1.5 disabled:opacity-50"
                      >
                        <CheckCircle2 className="w-4 h-4" />
                        <span>
                          {draftApprovedTotals.proposedCashPayable > 0
                            ? 'Approve Full (→ Awaiting Payment)'
                            : 'Approve Advance Claim (₹0 Cash Payable)'}
                        </span>
                      </button>
                    )}

                    {canAdminApprove && (
                      <button
                        type="button"
                        disabled={isProcessing}
                        onClick={() => runReviewAction('admin_partial_approve')}
                        className="px-4 py-2 rounded-xl font-bold text-white bg-[#123B66] hover:bg-[#1a4a7f] flex items-center gap-1.5 disabled:opacity-50"
                      >
                        <CheckCircle2 className="w-4 h-4 text-[#F5C542]" />
                        <span>
                          {draftApprovedTotals.proposedCashPayable > 0
                            ? 'Partially Approve (→ Awaiting Payment)'
                            : 'Partially Approve (₹0 Cash Payable)'}
                        </span>
                      </button>
                    )}

                    {canAdminReturnOrReject && (
                      <>
                        <button
                          type="button"
                          disabled={isProcessing}
                          onClick={() => runReviewAction('admin_return')}
                          className="px-4 py-2 rounded-xl font-bold text-orange-800 bg-orange-50 hover:bg-orange-100 border border-orange-200 flex items-center gap-1.5 disabled:opacity-50"
                        >
                          <RotateCcw className="w-4 h-4" />
                          <span>Return for Correction</span>
                        </button>
                        <button
                          type="button"
                          disabled={isProcessing}
                          onClick={() => runReviewAction('admin_reject')}
                          className="px-4 py-2 rounded-xl font-bold text-red-700 bg-red-50 hover:bg-red-100 border border-red-200 flex items-center gap-1.5 disabled:opacity-50"
                        >
                          <XCircle className="w-4 h-4" />
                          <span>Reject Claim</span>
                        </button>
                      </>
                    )}
                  </div>
                </div>
              )}
            </div>
          ) : (
            /* Immutable Revision & Audit History Tab */
            <div className="space-y-6 text-xs">
              {isLoadingHistory ? (
                <p className="text-center text-[#667085] py-8">Loading immutable revision & audit history...</p>
              ) : (
                <>
                  {/* Chronological Audit Timeline */}
                  <div className="space-y-3">
                    <h4 className="font-extrabold text-[#172033] text-sm flex items-center gap-2">
                      <Clock className="w-4 h-4 text-[#3D78C5]" />
                      <span>Audit Trail (Read-Only • IST Timestamps)</span>
                    </h4>
                    {auditLogs.length === 0 ? (
                      <p className="text-[#667085] bg-[#F8FAFC] p-4 rounded-2xl border border-[#E4EAF1]">
                        No audit entries recorded for this claim yet.
                      </p>
                    ) : (
                      <div className="space-y-2.5">
                        {auditLogs.map((log) => (
                          <div
                            key={log.id}
                            className="p-3.5 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] space-y-1"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="font-extrabold text-[#123B66]">{log.action}</span>
                              <span className="font-mono text-[11px] text-[#667085]">
                                {formatIstTimestamp(log.timestamp)}
                              </span>
                            </div>
                            <p className="text-[#172033]">
                              Actor: <strong>{log.actorName}</strong> ({log.actorId}, {log.actorRole})
                            </p>
                            {(log.previousValue || log.updatedValue) && (
                              <p className="font-mono text-[11px] text-[#667085]">
                                {log.previousValue || '—'} → <strong className="text-[#172033]">{log.updatedValue || '—'}</strong>
                              </p>
                            )}
                            {log.comments && (
                              <p className="text-[#172033] bg-white px-2.5 py-1.5 rounded-xl border border-[#E4EAF1]">
                                {log.comments}
                              </p>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Immutable Version Snapshots */}
                  <div className="space-y-3">
                    <h4 className="font-extrabold text-[#172033] text-sm flex items-center gap-2">
                      <History className="w-4 h-4 text-[#3D78C5]" />
                      <span>Immutable Revision Snapshots (v1, v2, ...)</span>
                    </h4>
                    {revisions.length === 0 ? (
                      <p className="text-[#667085] bg-[#F8FAFC] p-4 rounded-2xl border border-[#E4EAF1]">
                        No submitted revisions yet (still Draft).
                      </p>
                    ) : (
                      <div className="space-y-2">
                        {revisions.map((rev) => {
                          const isOpen = expandedRev === rev.version;
                          return (
                            <div key={rev.version} className="rounded-2xl border border-[#E4EAF1] overflow-hidden">
                              <button
                                type="button"
                                onClick={() => setExpandedRev(isOpen ? null : rev.version)}
                                className="w-full px-4 py-3 bg-white hover:bg-[#F8FAFC] flex flex-wrap items-center justify-between gap-2 text-left"
                              >
                                <div>
                                  <span className="font-mono font-extrabold text-[#123B66] mr-2">
                                    v{rev.version}
                                  </span>
                                  <span className="font-bold text-[#172033] mr-2">{rev.actionType}</span>
                                  <span className="text-[#667085]">
                                    by {rev.actorName} ({rev.actorId})
                                  </span>
                                </div>
                                <div className="flex items-center gap-3">
                                  <span className="font-mono font-bold text-[#123B66]">
                                    Claimed: {formatPaiseAsINR(readClaimAmountPaise(rev.snapshot as Record<string, any>, 'totalClaimedPaise', 'totalClaimed'))}
                                    {readClaimAmountPaise(rev.snapshot as Record<string, any>, 'totalApprovedPaise', 'totalApproved') > 0
                                      ? ` • Approved: ${formatPaiseAsINR(readClaimAmountPaise(rev.snapshot as Record<string, any>, 'totalApprovedPaise', 'totalApproved'))}`
                                      : ''}
                                  </span>
                                  <span className="font-mono text-[11px] text-[#667085]">
                                    {formatIstTimestamp(rev.createdAt)}
                                  </span>
                                  {isOpen ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                                </div>
                              </button>
                              {isOpen && (
                                <div className="p-4 bg-[#F8FAFC] border-t border-[#E4EAF1] space-y-2">
                                  {rev.comments && <p className="text-[#172033] font-semibold">{rev.comments}</p>}
                                  <p className="text-[11px] text-[#667085]">
                                    Status in snapshot: <strong>{rev.snapshot.status}</strong> •{' '}
                                    {rev.snapshot.visits?.length || 0} visit(s)
                                    {rev.snapshot.siteAllowance
                                      ? ` • Site Allowance: ${rev.snapshot.siteAllowance.eligiblePresentDays}d × ${formatPaiseAsINR(
                                          getSiteAllowancePaise(rev.snapshot.siteAllowance).dailyRatePaise
                                        )} (${rev.snapshot.siteAllowance.status}, Approved: ${formatPaiseAsINR(
                                          getSiteAllowancePaise(rev.snapshot.siteAllowance).approvedPaise
                                        )})`
                                      : ''}
                                  </p>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-4 border-t border-[#E4EAF1] bg-[#F8FAFC] flex items-center justify-end">
          <button
            type="button"
            onClick={onClose}
            className="px-5 py-2 rounded-xl text-xs font-bold text-[#123B66] bg-white border border-[#E4EAF1] hover:bg-[#EAF2FB]"
          >
            Close
          </button>
        </div>
      </div>
    </div>
    </ModalPortal>
  );
};
