import React, { useCallback, useEffect, useState } from 'react';
import { ModalPortal } from '../ui';
import { CalendarClock, Loader2, Pencil, Plus, Trash2, X } from 'lucide-react';
import type {
  AttendanceShiftDefinition,
  EmployeeDirectoryItem,
  EmployeeShiftAssignmentDoc,
} from '../../types';
import {
  getAttendancePolicyApi,
  listShiftAssignmentsApi,
  mutateShiftAssignmentApi,
} from '../../services/authApi';
import { resolveShiftAssignmentErrorMessage } from '../../utils/attendancePolicyV2';
import { getCompanyDateString, IST_TIMEZONE } from '../../utils/dateUtils';
import { classifyAssignmentStatus } from '../../utils/attendanceShiftHelpers';

interface ShiftAssignmentsModalProps {
  employee: EmployeeDirectoryItem | null;
  onClose: () => void;
}

export const ShiftAssignmentsModal: React.FC<ShiftAssignmentsModalProps> = ({ employee, onClose }) => {
  const [assignments, setAssignments] = useState<EmployeeShiftAssignmentDoc[]>([]);
  const [shifts, setShifts] = useState<AttendanceShiftDefinition[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [shiftId, setShiftId] = useState('');
  const [effectiveFrom, setEffectiveFrom] = useState('');
  const [effectiveTo, setEffectiveTo] = useState('');
  const [slotOrder, setSlotOrder] = useState(1);
  const [companyTz, setCompanyTz] = useState(IST_TIMEZONE);
  const [allowMultiShift, setAllowMultiShift] = useState(false);
  const [maxShiftsPerDay, setMaxShiftsPerDay] = useState(1);

  const loadData = useCallback(async () => {
    if (!employee) return;
    setLoading(true);
    setError(null);
    try {
      const [assignRes, policyRes] = await Promise.all([
        listShiftAssignmentsApi(employee.employeeId),
        getAttendancePolicyApi(),
      ]);
      const effVer = policyRes?.effectiveVersion || policyRes?.activeVersion || null;
      const policyShifts: AttendanceShiftDefinition[] = Array.isArray(effVer?.shifts)
        ? effVer.shifts
        : [];
      setShifts(policyShifts);
      setCompanyTz(effVer?.timezone || IST_TIMEZONE);
      setAllowMultiShift(Boolean(effVer?.allowMultipleShiftsPerDay));
      setMaxShiftsPerDay(effVer?.allowMultipleShiftsPerDay ? Number(effVer?.maxShiftsPerEmployeePerDay || 2) : 1);
      setAssignments(Array.isArray(assignRes?.assignments) ? assignRes.assignments : []);
      if (policyShifts.length > 0) {
        setShiftId((prev) => prev || policyShifts[0].shiftId);
      }
    } catch (err: any) {
      setError(err?.message || 'Unable to load shift assignments.');
    } finally {
      setLoading(false);
    }
  }, [employee]);

  useEffect(() => {
    if (employee) {
      setEditingId(null);
      setEffectiveFrom('');
      setEffectiveTo('');
      setSlotOrder(1);
      setSuccessMsg(null);
      void loadData();
    }
  }, [employee, loadData]);

  useEffect(() => {
    if (!employee) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [employee, saving, onClose]);

  if (!employee) return null;

  const resetForm = () => {
    setEditingId(null);
    setShiftId(shifts[0]?.shiftId || '');
    setEffectiveFrom('');
    setEffectiveTo('');
    setSlotOrder(1);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    if (!shiftId || !effectiveFrom) {
      setError('Shift and effective start date are required.');
      return;
    }
    if (effectiveTo && effectiveTo < effectiveFrom) {
      setError('Effective end date cannot be earlier than effective start date.');
      return;
    }

    setSaving(true);
    setError(null);
    setSuccessMsg(null);
    try {
      await mutateShiftAssignmentApi({
        action: editingId ? 'update' : 'create',
        employeeId: employee.employeeId,
        ...(editingId ? { assignmentId: editingId } : {}),
        shiftId,
        effectiveFrom,
        effectiveTo: effectiveTo || null,
        slotOrder,
      });
      setSuccessMsg(editingId ? 'Shift assignment updated.' : 'Shift assignment created.');
      resetForm();
      await loadData();
    } catch (err: any) {
      setError(resolveShiftAssignmentErrorMessage(err?.code, err?.message));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (assignmentId: string) => {
    if (saving) return;
    if (typeof window !== 'undefined' && !window.confirm('Delete this shift assignment?')) return;
    setSaving(true);
    setError(null);
    setSuccessMsg(null);
    try {
      await mutateShiftAssignmentApi({
        action: 'delete',
        employeeId: employee.employeeId,
        assignmentId,
      });
      setSuccessMsg('Shift assignment deleted.');
      if (editingId === assignmentId) resetForm();
      await loadData();
    } catch (err: any) {
      setError(err?.message || 'Failed to delete shift assignment.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalPortal>
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/50 backdrop-blur-sm p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Shift Assignments — ${employee.fullName}`}
        className="w-full max-w-2xl rounded-2xl bg-white shadow-xl border border-slate-200 overflow-hidden max-h-[90vh] flex flex-col"
      >
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 bg-slate-50">
          <div className="flex items-center gap-2.5">
            <CalendarClock className="w-5 h-5 text-[#0F2D52]" />
            <div>
              <h3 className="text-base font-bold text-slate-900">
                Shift Assignments — {employee.fullName}
              </h3>
              <p className="text-xs text-slate-600">{employee.employeeId}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-lg text-slate-500 hover:bg-slate-200/70"
            aria-label="Close shift assignments"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-6 overflow-y-auto space-y-5">
          {error && (
            <div className="rounded-xl bg-red-50 border border-red-200 px-3.5 py-2.5 text-xs font-medium text-red-700">
              {error}
            </div>
          )}
          {successMsg && (
            <div className="rounded-xl bg-emerald-50 border border-emerald-200 px-3.5 py-2.5 text-xs font-medium text-emerald-700">
              {successMsg}
            </div>
          )}

          <form onSubmit={handleSubmit} className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold uppercase tracking-wider text-slate-700">
                {editingId ? 'Edit Assignment' : 'Assign Shift'}
              </span>
              {editingId && (
                <button type="button" onClick={resetForm} className="text-xs font-semibold text-blue-700 hover:underline">
                  Cancel Edit
                </button>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Shift</label>
                <select
                  value={shiftId}
                  onChange={(e) => setShiftId(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                  required
                >
                  {shifts.length === 0 ? (
                    <option value="">No v2.1 shifts configured</option>
                  ) : (
                    shifts.map((s) => (
                      <option key={s.shiftId} value={s.shiftId}>
                        {s.name} ({s.startTime} – {s.endTime}{s.isOvernight ? ' +1d' : ''})
                      </option>
                    ))
                  )}
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Slot Order (1–3)</label>
                <input
                  type="number"
                  min={1}
                  max={3}
                  value={slotOrder}
                  onChange={(e) => setSlotOrder(Number(e.target.value) || 1)}
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Effective From</label>
                <input
                  type="date"
                  value={effectiveFrom}
                  onChange={(e) => setEffectiveFrom(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                  required
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Effective To (Optional)</label>
                <input
                  type="date"
                  value={effectiveTo}
                  onChange={(e) => setEffectiveTo(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                />
              </div>
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={saving || shifts.length === 0}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#0F2D52] px-4 py-2 text-xs font-semibold text-white hover:bg-[#163F73] disabled:opacity-60"
              >
                {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
                <span>{editingId ? 'Update Assignment' : 'Add Assignment'}</span>
              </button>
            </div>
          </form>

          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-600">
                Configured Assignments ({assignments.length})
              </h4>
              <span className="text-[11px] font-medium text-slate-500">
                {allowMultiShift
                  ? `Multi-shift enabled (max ${maxShiftsPerDay}/day)`
                  : 'Single-shift policy (1/day)'}
              </span>
            </div>
            {loading ? (
              <div className="py-6 flex items-center justify-center text-xs text-slate-500 gap-2">
                <Loader2 className="w-4 h-4 animate-spin" /> Loading assignments...
              </div>
            ) : assignments.length === 0 ? (
              <p className="text-xs text-slate-500 py-4">
                No custom shift assignments. Employee uses the company default shift.
              </p>
            ) : (
              <div className="divide-y divide-slate-200 rounded-xl border border-slate-200">
                {assignments.map((a) => {
                  const status = classifyAssignmentStatus(a, getCompanyDateString(companyTz));
                  const shiftDef = shifts.find((s) => s.shiftId === a.shiftId);
                  return (
                  <div key={a.assignmentId} className="flex items-center justify-between px-4 py-3 text-xs">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-bold text-slate-900">
                          {shiftDef ? `${shiftDef.name} (${a.shiftId})` : a.shiftId}
                        </span>
                        <span className="text-slate-500">Slot {a.slotOrder}</span>
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                            status === 'Active'
                              ? 'bg-emerald-100 text-emerald-800'
                              : status === 'Upcoming'
                                ? 'bg-blue-100 text-blue-800'
                                : 'bg-slate-200 text-slate-700'
                          }`}
                        >
                          {status}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-600 mt-0.5">
                        {a.effectiveFrom} → {a.effectiveTo || 'Ongoing'}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => {
                          setEditingId(a.assignmentId);
                          setShiftId(a.shiftId);
                          setEffectiveFrom(a.effectiveFrom);
                          setEffectiveTo(a.effectiveTo || '');
                          setSlotOrder(a.slotOrder || 1);
                        }}
                        className="p-2 rounded-lg text-slate-600 hover:bg-slate-100"
                        title="Edit assignment"
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => void handleDelete(a.assignmentId)}
                        className="p-2 rounded-lg text-red-600 hover:bg-red-50"
                        title="Delete assignment"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
    </ModalPortal>
  );
};
