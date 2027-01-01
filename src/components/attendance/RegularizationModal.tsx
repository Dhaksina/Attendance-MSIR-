import React, { useEffect, useMemo, useState } from 'react';
import { ModalPortal } from '../ui';
import {
  AlertTriangle,
  Lock,
  Send,
  X,
} from 'lucide-react';
import { useAttendance } from '../../context/AttendanceContext';
import { useAuth } from '../../context/AuthContext';
import { DailyAttendanceRecord, RegularizationRequest } from '../../types';
import { dbService } from '../../services/dbService';
import { getIstDateString } from '../../utils/dateUtils';
import { resolveEmployeeApplicableShifts } from '../../utils/attendanceShiftHelpers';

interface RegularizationModalProps {
  isOpen: boolean;
  onClose: () => void;
  defaultDate?: string;
}

export const RegularizationModal: React.FC<RegularizationModalProps> = ({
  isOpen,
  onClose,
  defaultDate,
}) => {
  const { user, companyId } = useAuth();
  const {
    applyRegularization,
    attendanceHistory = [],
    assignedShifts = [],
    activeV21Shifts = [],
    activeV21Policy,
  } = useAttendance();

  const initialDate = defaultDate || getIstDateString();
  const [date, setDate] = useState(initialDate);
  const [selectedShiftId, setSelectedShiftId] = useState<string>('');
  const [punchType, setPunchType] = useState<RegularizationRequest['punchType']>('Both (Full Day)');
  const [requestedCheckIn, setRequestedCheckIn] = useState('09:00 AM');
  const [requestedCheckOut, setRequestedCheckOut] = useState('05:30 PM');
  const [category, setCategory] = useState<RegularizationRequest['category']>('Biometric Device Glitch');
  const [reason, setReason] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [fetchedRecords, setFetchedRecords] = useState<DailyAttendanceRecord[]>([]);
  const [isLoadingExisting, setIsLoadingExisting] = useState(false);

  const { shifts: applicableShiftsForDate } = useMemo(
    () =>
      resolveEmployeeApplicableShifts({
        assignments: assignedShifts,
        policyShifts: activeV21Shifts,
        defaultShiftId: activeV21Policy?.defaultShiftId,
        allowMultipleShiftsPerDay: activeV21Policy?.allowMultipleShiftsPerDay,
        todayIso: date || getIstDateString(),
      }),
    [
      assignedShifts,
      activeV21Shifts,
      activeV21Policy?.defaultShiftId,
      activeV21Policy?.allowMultipleShiftsPerDay,
      date,
    ]
  );

  const requiresShiftSelection = applicableShiftsForDate.length > 1;
  const shiftSelectionMissing = requiresShiftSelection && !selectedShiftId;

  useEffect(() => {
    setSubmitError(null);
    setDate(defaultDate || getIstDateString());
  }, [defaultDate, isOpen]);

  useEffect(() => {
    if (!isOpen) {
      setSelectedShiftId('');
      return;
    }
    if (applicableShiftsForDate.length === 1) {
      setSelectedShiftId(applicableShiftsForDate[0].shiftId);
    } else if (applicableShiftsForDate.length > 1) {
      setSelectedShiftId((prev) =>
        prev && applicableShiftsForDate.some((s) => s.shiftId === prev) ? prev : ''
      );
    } else {
      setSelectedShiftId('');
    }
  }, [isOpen, date, applicableShiftsForDate]);

  // Fetch existing attendance for the selected date (supports both today and >62-day history)
  useEffect(() => {
    if (!isOpen || !companyId || !user?.employeeId || !date) {
      setFetchedRecords([]);
      setIsLoadingExisting(false);
      return;
    }

    const controller = new AbortController();
    setIsLoadingExisting(true);
    dbService
      .getAttendanceRecords(
        { companyId, role: 'employee', employeeId: user.employeeId },
        { startDate: date, endDate: date, signal: controller.signal }
      )
      .then((rows) => {
        if (controller.signal.aborted) return;
        const matches = rows.filter(
          (r) =>
            r.date === date &&
            r.employeeId === user.employeeId &&
            r.recordKind !== 'multi_shift_rollup'
        );
        setFetchedRecords(matches);
        setIsLoadingExisting(false);
      })
      .catch((err: any) => {
        if (controller.signal.aborted) return;
        console.warn('Regularization existing-record lookup failed:', err?.code || 'unknown');
        setFetchedRecords([]);
        setSubmitError((prev) => prev || 'Unable to verify existing attendance for this date. Please retry.');
        setIsLoadingExisting(false);
      });

    return () => {
      controller.abort();
    };
  }, [isOpen, companyId, user?.employeeId, date]);

  const existingRecord = useMemo(() => {
    if (!user?.employeeId || !date) return null;
    if (requiresShiftSelection && !selectedShiftId) return null;
    const pool =
      fetchedRecords.length > 0
        ? fetchedRecords
        : attendanceHistory.filter(
            (r) =>
              r.date === date &&
              r.employeeId === user.employeeId &&
              r.recordKind !== 'multi_shift_rollup'
          );
    if (selectedShiftId) {
      const exact = pool.find((r) => String(r.shiftId || '').trim() === selectedShiftId);
      if (exact) return exact;
      if (!requiresShiftSelection && pool.length === 1 && !pool[0].shiftId) {
        return pool[0];
      }
      return null;
    }
    return pool[0] || null;
  }, [
    fetchedRecords,
    attendanceHistory,
    user?.employeeId,
    date,
    requiresShiftSelection,
    selectedShiftId,
  ]);

  const existingCheckIn = existingRecord?.checkIn ? String(existingRecord.checkIn).trim() : '';
  const existingCheckOut = existingRecord?.checkOut ? String(existingRecord.checkOut).trim() : '';

  const isCheckInLocked = punchType === 'Missed Check Out';
  const isCheckOutLocked = punchType === 'Missed Check In' && Boolean(existingCheckOut);

  // Sync displayed check-in / check-out fields when punchType or existing record changes
  useEffect(() => {
    if (!isOpen) return;
    if (punchType === 'Missed Check Out') {
      setRequestedCheckIn(existingCheckIn);
      setRequestedCheckOut((prev) => (prev && prev !== existingCheckOut ? prev : '05:30 PM'));
    } else if (punchType === 'Missed Check In') {
      setRequestedCheckIn((prev) => (prev && prev !== existingCheckIn ? prev : '09:00 AM'));
      setRequestedCheckOut(existingCheckOut);
    } else {
      setRequestedCheckIn(existingCheckIn || '09:00 AM');
      setRequestedCheckOut(existingCheckOut || '05:30 PM');
    }
  }, [isOpen, punchType, existingCheckIn, existingCheckOut]);

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reason.trim()) return;

    if (shiftSelectionMissing) {
      setSubmitError(`Multiple shifts apply on ${date}. Please select a shift before submitting.`);
      return;
    }

    if (punchType === 'Missed Check Out' && !existingCheckIn) {
      setSubmitError(
        `No existing check-in found for ${date}. Select "Both (Full Day Missed)" or "Missed Check In Only" instead.`
      );
      return;
    }

    setSubmitError(null);
    setIsSubmitting(true);
    try {
      await applyRegularization({
        employeeId: user?.employeeId || '',
        employeeName: user?.name || 'Staff Member',
        department: user?.department || 'Operations',
        avatarUrl:
          user?.avatarUrl ||
          'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=400&auto=format&fit=crop&q=80',
        date,
        ...(selectedShiftId ? { shiftId: selectedShiftId } : {}),
        punchType,
        requestedCheckIn: punchType === 'Missed Check Out' ? existingCheckIn : requestedCheckIn.trim(),
        requestedCheckOut:
          punchType === 'Missed Check In' && existingCheckOut
            ? existingCheckOut
            : requestedCheckOut.trim(),
        category,
        reason,
      });

      setReason('');
      onClose();
    } catch (err: any) {
      setSubmitError(err?.message || 'Unable to submit regularization request.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <ModalPortal>
    <div className="fixed inset-0 z-[60] bg-black/40 backdrop-blur-sm flex items-center justify-center p-4 animate-fade-in">
      <div className="bg-white rounded-3xl p-6 sm:p-8 max-w-lg w-full border border-[#E4EAF1] shadow-soft-xl relative max-h-[90vh] overflow-y-auto">
        <button
          type="button"
          onClick={onClose}
          className="absolute top-6 right-6 p-2 rounded-full bg-[#F8FAFC] text-[#667085] hover:bg-[#EAF2FB] transition-colors"
        >
          <X className="w-5 h-5" />
        </button>

        <div>
          <span className="text-xs font-bold uppercase tracking-wider text-[#3D78C5] bg-[#EAF2FB] px-2.5 py-0.5 rounded-full">
            Missed Attendance Regularization
          </span>
          <h3 className="text-xl font-extrabold text-[#172033] tracking-tight mt-1.5">
            Apply for Attendance Correction
          </h3>
          <p className="text-xs text-[#667085] mt-1 leading-relaxed">
            Missed your biometric punch or worked on-duty? Submit this request. Existing valid punches are preserved automatically.
          </p>
        </div>

        {/* Warning Policy Alert */}
        <div className="mt-4 p-3.5 rounded-2xl bg-amber-50/80 border border-amber-200 flex items-start gap-2.5 text-xs text-amber-900 leading-relaxed">
          <AlertTriangle className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
          <span>
            <strong>Admin Approval Required:</strong> Attendance will remain marked as Absent/Incomplete until reviewed and approved by the HR Administrator.
          </span>
        </div>

        {/* Existing Record Summary */}
        <div className="mt-3 p-3 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] text-xs flex flex-wrap items-center justify-between gap-2">
          <span className="font-bold text-[#123B66]">
            Existing Punches ({date}):
          </span>
          {isLoadingExisting ? (
            <span className="text-[#667085]">Checking attendance record...</span>
          ) : (
            <div className="flex items-center gap-3 font-mono">
              <span>
                In: <strong className="text-[#172033]">{existingCheckIn || 'Missing'}</strong>
              </span>
              <span>
                Out: <strong className="text-[#172033]">{existingCheckOut || 'Missing'}</strong>
              </span>
            </div>
          )}
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 mt-5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            <div>
              <label className="text-xs font-bold text-[#172033] block mb-1">
                Missed Date
              </label>
              <input
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                required
                className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium focus:outline-none focus:border-[#3D78C5]"
              />
            </div>

            <div>
              <label className="text-xs font-bold text-[#172033] block mb-1">
                Missed Punch Type
              </label>
              <select
                value={punchType}
                onChange={(e) => setPunchType(e.target.value as RegularizationRequest['punchType'])}
                className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium focus:outline-none focus:border-[#3D78C5]"
              >
                <option value="Both (Full Day)">Both (Full Day Missed)</option>
                <option value="Missed Check In">Missed Check In Only</option>
                <option value="Missed Check Out">Missed Check Out Only</option>
              </select>
            </div>

            {requiresShiftSelection && (
              <div className="sm:col-span-2">
                <label
                  htmlFor="reg-shift-select"
                  className="text-xs font-bold text-[#172033] flex items-center justify-between gap-2 mb-1"
                >
                  <span>Shift (Required for Multi-Shift Date)</span>
                  {shiftSelectionMissing && (
                    <span className="text-[11px] font-semibold text-amber-700">Selection required</span>
                  )}
                </label>
                <select
                  id="reg-shift-select"
                  aria-label="Shift"
                  value={selectedShiftId}
                  onChange={(e) => {
                    setSelectedShiftId(e.target.value);
                    setSubmitError(null);
                  }}
                  required
                  className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium focus:outline-none focus:border-[#3D78C5]"
                >
                  <option value="">Select a shift to regularize...</option>
                  {applicableShiftsForDate.map((s) => (
                    <option key={s.shiftId} value={s.shiftId}>
                      {s.name} ({s.code || s.shiftId} · {s.startTime}–{s.endTime})
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div>
              <label className="text-xs font-bold text-[#172033] flex items-center justify-between gap-1 mb-1">
                <span>{isCheckInLocked ? 'Existing Check In' : 'Requested Check In Time'}</span>
                {isCheckInLocked && (
                  <span className="text-[10px] font-semibold text-emerald-700 inline-flex items-center gap-0.5">
                    <Lock className="w-3 h-3" />
                    Preserved
                  </span>
                )}
              </label>
              <input
                type="text"
                placeholder={isCheckInLocked ? 'No existing check-in found' : 'e.g. 09:00 AM'}
                value={isCheckInLocked ? existingCheckIn : requestedCheckIn}
                onChange={(e) => {
                  if (!isCheckInLocked) setRequestedCheckIn(e.target.value);
                }}
                readOnly={isCheckInLocked}
                disabled={isCheckInLocked}
                required={!isCheckInLocked}
                className={`w-full px-3 py-2 border rounded-xl text-xs sm:text-sm font-mono focus:outline-none ${
                  isCheckInLocked
                    ? 'bg-slate-100 border-slate-200 text-[#475569] cursor-not-allowed'
                    : 'bg-[#F8FAFC] border-[#E4EAF1] focus:border-[#3D78C5]'
                }`}
              />
            </div>

            <div>
              <label className="text-xs font-bold text-[#172033] flex items-center justify-between gap-1 mb-1">
                <span>{isCheckOutLocked ? 'Existing Check Out' : 'Requested Check Out Time'}</span>
                {isCheckOutLocked && (
                  <span className="text-[10px] font-semibold text-emerald-700 inline-flex items-center gap-0.5">
                    <Lock className="w-3 h-3" />
                    Preserved
                  </span>
                )}
              </label>
              <input
                type="text"
                placeholder={
                  punchType === 'Missed Check In' && !existingCheckOut
                    ? 'Optional if not checked out'
                    : 'e.g. 05:30 PM'
                }
                value={isCheckOutLocked ? existingCheckOut : requestedCheckOut}
                onChange={(e) => {
                  if (!isCheckOutLocked) setRequestedCheckOut(e.target.value);
                }}
                readOnly={isCheckOutLocked}
                disabled={isCheckOutLocked}
                required={punchType !== 'Missed Check In'}
                className={`w-full px-3 py-2 border rounded-xl text-xs sm:text-sm font-mono focus:outline-none ${
                  isCheckOutLocked
                    ? 'bg-slate-100 border-slate-200 text-[#475569] cursor-not-allowed'
                    : 'bg-[#F8FAFC] border-[#E4EAF1] focus:border-[#3D78C5]'
                }`}
              />
            </div>
          </div>

          <div>
            <label className="text-xs font-bold text-[#172033] block mb-1">
              Regularization Reason Category
            </label>
            <select
              value={category}
              onChange={(e) => setCategory(e.target.value as RegularizationRequest['category'])}
              className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium focus:outline-none focus:border-[#3D78C5]"
            >
              <option value="Biometric Device Glitch">Biometric Device Glitch / Reader Down</option>
              <option value="On-Duty Client Visit">On-Duty Client Visit / Field Work</option>
              <option value="Forgot Punch">Forgot to Check In / Check Out</option>
              <option value="Network Outage">Network / Campus Wi-Fi Outage</option>
              <option value="Official Travel">Official Travel / Transit</option>
            </select>
          </div>

          <div>
            <label className="text-xs font-bold text-[#172033] block mb-1">
              Detailed Explanation for Admin
            </label>
            <textarea
              rows={3}
              placeholder="Provide exact context (e.g., Device at Tower B gave timeout error, arrived at 9:15 AM)..."
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              required
              className="w-full px-3.5 py-2.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm text-[#172033] focus:outline-none focus:border-[#3D78C5]"
            />
          </div>

          {submitError && (
            <div className="p-3 bg-red-50 border border-red-200 rounded-xl flex items-start gap-2 text-xs text-red-700">
              <AlertTriangle className="w-4 h-4 text-red-500 flex-shrink-0 mt-0.5" />
              <span className="font-semibold">{submitError}</span>
            </div>
          )}

          <div className="flex items-center justify-end gap-3 pt-3 border-t border-[#E4EAF1]">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2.5 rounded-xl text-xs font-bold text-[#667085] hover:bg-[#F8FAFC]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting || shiftSelectionMissing}
              className="px-6 py-2.5 rounded-xl font-bold text-xs text-white bg-[#123B66] hover:bg-[#1a4a7f] shadow-soft-xs transition-colors flex items-center gap-2 disabled:opacity-50"
            >
              <Send className="w-3.5 h-3.5 text-[#F5C542]" />
              <span>{isSubmitting ? 'Submitting...' : 'Submit to Admin for Approval'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
    </ModalPortal>
  );
};
