import React, { useMemo, useRef, useState } from 'react';
import { ModalPortal } from '../ui';
import { X, CreditCard, AlertTriangle } from 'lucide-react';
import { useClaims } from '../../context/ClaimsContext';
import { MonthlyClaim } from '../../types/claims';
import { formatPaiseAsINR, fromPaise } from '../../utils/claimsCurrency';
import {
  getClaimTotalsPaise,
  getPaymentAmountPaise,
  parseExactRupeeInputToPaise,
} from '../../utils/claimsMoneyHelpers';
import { getIstDateString } from '../../utils/dateUtils';

interface ClaimPaymentModalProps {
  claim: MonthlyClaim;
  onClose: () => void;
}

export const ClaimPaymentModal: React.FC<ClaimPaymentModalProps> = ({ claim: initialClaim, onClose }) => {
  const { claims, payments, recordClaimPayment } = useClaims();
  const claim = useMemo(
    () => claims.find((c) => c.id === initialClaim.id) || initialClaim,
    [claims, initialClaim]
  );

  const claimPayments = useMemo(
    () =>
      payments
        .filter((p) => p.claimId === claim.id)
        .sort((a, b) => (a.instalmentNumber || 0) - (b.instalmentNumber || 0)),
    [payments, claim.id]
  );

  const claimTotals = useMemo(() => getClaimTotalsPaise(claim), [claim]);

  const [amountPaid, setAmountPaid] = useState<string>(() =>
    String(fromPaise(getClaimTotalsPaise(claim).outstandingPayablePaise))
  );
  const [paymentDate, setPaymentDate] = useState<string>(() => getIstDateString());
  const [paymentMode, setPaymentMode] = useState<'Cash' | 'Bank Transfer' | 'UPI'>('Bank Transfer');
  const [referenceNo, setReferenceNo] = useState('');
  const [remarks, setRemarks] = useState('');
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const lockRef = useRef(false);

  const handleRecordPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (lockRef.current || isProcessing) return;
    setErrorBanner(null);

    const parsedAmount = parseExactRupeeInputToPaise(amountPaid, { allowZero: false });
    if (!parsedAmount.ok) {
      setErrorBanner(parsedAmount.error);
      return;
    }

    lockRef.current = true;
    setIsProcessing(true);
    try {
      await recordClaimPayment({
        claimId: claim.id,
        amountPaid: parsedAmount.rupees,
        amountPaidPaise: parsedAmount.paise,
        paymentDate,
        paymentMode,
        referenceNo: referenceNo.trim() || undefined,
        remarks: remarks.trim() || undefined,
      });
      onClose();
    } catch (err: any) {
      setErrorBanner(err?.message || 'Failed to record payment.');
    } finally {
      lockRef.current = false;
      setIsProcessing(false);
    }
  };

  return (
    <ModalPortal>
    <div className="fixed inset-0 z-[60] bg-black/55 backdrop-blur-sm flex items-center justify-center p-2 sm:p-4 overflow-y-auto animate-fade-in">
      <div className="bg-white rounded-3xl max-w-xl w-full border border-[#E4EAF1] shadow-soft-2xl overflow-hidden text-xs">
        <div className="p-5 sm:p-6 border-b border-[#E4EAF1] bg-[#F8FAFC] flex items-center justify-between gap-3">
          <div>
            <span className="text-[11px] font-bold uppercase tracking-wider px-2.5 py-0.5 rounded-full bg-[#123B66] text-white">
              {claim.claimMonthKey} • {claim.status}
            </span>
            <h3 className="text-lg font-extrabold text-[#172033] mt-1">
              Record Reimbursement Payment — {claim.employeeName}
            </h3>
            <p className="text-[11px] text-[#667085] mt-0.5">
              Separate from HRMS Payroll. Supports single full or multi-instalment payments.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-xl hover:bg-white text-[#667085]"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleRecordPayment} className="p-5 sm:p-6 space-y-4">
          <div className="grid grid-cols-3 gap-3 p-3.5 rounded-2xl bg-[#EAF2FB]/60 border border-[#CBE0F7] font-mono">
            <div>
              <span className="text-[10px] font-bold uppercase text-[#667085] block">Approved</span>
              <span className="text-sm font-extrabold text-[#172033]">
                {formatPaiseAsINR(claimTotals.totalApprovedPaise)}
              </span>
            </div>
            <div>
              <span className="text-[10px] font-bold uppercase text-[#667085] block">Paid So Far</span>
              <span className="text-sm font-extrabold text-emerald-700">
                {formatPaiseAsINR(claimTotals.totalPaidPaise)}
              </span>
            </div>
            <div>
              <span className="text-[10px] font-bold uppercase text-[#667085] block">Outstanding Due</span>
              <span className="text-sm font-extrabold text-[#123B66]">
                {formatPaiseAsINR(claimTotals.outstandingPayablePaise)}
              </span>
            </div>
          </div>

          {errorBanner && (
            <div className="p-3 rounded-2xl bg-red-50 border border-red-200 text-red-800 font-semibold flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
              <span>{errorBanner}</span>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="font-bold text-[#172033]">Amount Paid (₹) *</label>
                <button
                  type="button"
                  onClick={() => setAmountPaid(String(fromPaise(claimTotals.outstandingPayablePaise)))}
                  className="text-[10px] font-bold text-[#3D78C5] hover:underline"
                >
                  Pay Full Balance
                </button>
              </div>
              <input
                type="number"
                min="1"
                step="0.01"
                value={amountPaid}
                onChange={(e) => setAmountPaid(e.target.value)}
                className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl font-mono font-bold text-[#172033]"
              />
            </div>

            <div>
              <label className="font-bold text-[#172033] block mb-1">Payment Date (IST) *</label>
              <input
                type="date"
                value={paymentDate}
                onChange={(e) => setPaymentDate(e.target.value)}
                className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl font-mono"
              />
            </div>

            <div>
              <label className="font-bold text-[#172033] block mb-1">Payment Mode *</label>
              <select
                value={paymentMode}
                onChange={(e) => setPaymentMode(e.target.value as any)}
                className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl font-semibold"
              >
                <option value="Bank Transfer">Bank Transfer</option>
                <option value="UPI">UPI</option>
                <option value="Cash">Cash</option>
              </select>
            </div>

            <div>
              <label className="font-bold text-[#172033] block mb-1">
                Transaction / Reference No {paymentMode !== 'Cash' && '*'}
              </label>
              <input
                type="text"
                placeholder={paymentMode === 'Cash' ? 'Voucher # (Optional)' : 'UTR / IMPS / UPI Ref #'}
                value={referenceNo}
                onChange={(e) => setReferenceNo(e.target.value)}
                className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl"
              />
            </div>
          </div>

          <div>
            <label className="font-bold text-[#172033] block mb-1">Admin Payment Remarks</label>
            <input
              type="text"
              placeholder="Instalment notes..."
              value={remarks}
              onChange={(e) => setRemarks(e.target.value)}
              className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl"
            />
          </div>

          {claimPayments.length > 0 && (
            <div className="p-3 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] space-y-1.5">
              <span className="text-[10px] font-extrabold uppercase text-[#667085] block">
                Previous Instalments ({claimPayments.length})
              </span>
              {claimPayments.map((p) => (
                <div key={p.id} className="flex justify-between text-[11px] font-mono">
                  <span>
                    #{p.instalmentNumber} • {p.paymentDate} ({p.paymentMode}
                    {p.referenceNo ? ` • ${p.referenceNo}` : ''})
                  </span>
                  <span className="font-bold text-emerald-700">
                    {formatPaiseAsINR(getPaymentAmountPaise(p))}
                  </span>
                </div>
              ))}
            </div>
          )}

          <div className="pt-2 flex items-center justify-end gap-2.5">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl font-bold text-[#667085] hover:bg-[#F8FAFC]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isProcessing}
              className="px-5 py-2.5 rounded-xl font-extrabold text-white bg-emerald-600 hover:bg-emerald-700 flex items-center gap-1.5 disabled:opacity-50"
            >
              <CreditCard className="w-4 h-4" />
              <span>{isProcessing ? 'Recording Payment...' : 'Record Payment Instalment'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
    </ModalPortal>
  );
};
