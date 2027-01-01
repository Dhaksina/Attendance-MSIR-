import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Plus,
  Trash2,
  Eye,
  X,
  AlertTriangle,
  RefreshCw,
  Clock,
  ShieldCheck,
  Calendar,
} from 'lucide-react';
import type {
  AttendanceBreakMode,
  AttendanceEarlyDepartureMode,
  AttendancePolicyPointerDoc,
  AttendancePolicyVersionConfig,
  AttendanceShiftDefinition,
  LocationType,
} from '../../types';
import {
  ALL_LOCATION_MODES,
  AttendancePolicyDraft,
  classifyPolicyVersionStatus,
  createDefaultShiftDefinition,
  getCompanyTodayIso,
  resolvePolicyPublishConflictGuidance,
} from '../../utils/attendancePolicyV2';

interface AttendancePolicyV2EditorProps {
  role: string;
  loading: boolean;
  saving: boolean;
  draft: AttendancePolicyDraft;
  setDraft: React.Dispatch<React.SetStateAction<AttendancePolicyDraft>>;
  pointer: AttendancePolicyPointerDoc | null;
  effectiveVersion: AttendancePolicyVersionConfig | null;
  scheduledFutureVersions: AttendancePolicyVersionConfig[];
  versions: AttendancePolicyVersionConfig[];
  loadError: string | null;
  conflictError: string | null;
  conflictCode?: string | null;
  onReloadPolicy: () => void;
  onPublish: () => void;
}

const TIMEZONE_OPTIONS = [
  { value: 'Asia/Kolkata', label: 'Asia/Kolkata (IST, UTC+05:30)' },
  { value: 'UTC', label: 'UTC (UTC+00:00)' },
  { value: 'Asia/Dubai', label: 'Asia/Dubai (GST, UTC+04:00)' },
  { value: 'Asia/Singapore', label: 'Asia/Singapore (SGT, UTC+08:00)' },
  { value: 'Europe/London', label: 'Europe/London (GMT/BST)' },
  { value: 'America/New_York', label: 'America/New_York (EST/EDT)' },
  { value: 'America/Los_Angeles', label: 'America/Los_Angeles (PST/PDT)' },
  { value: 'Australia/Sydney', label: 'Australia/Sydney (AEST/AEDT)' },
];

export const AttendancePolicyV2Editor: React.FC<AttendancePolicyV2EditorProps> = ({
  role,
  loading,
  saving,
  draft,
  setDraft,
  pointer,
  effectiveVersion,
  scheduledFutureVersions,
  versions,
  loadError,
  conflictError,
  conflictCode,
  onReloadPolicy,
  onPublish,
}) => {
  const isAdmin = role === 'admin';
  const [inspectedVersion, setInspectedVersion] = useState<AttendancePolicyVersionConfig | null>(null);
  const companyToday = getCompanyTodayIso(draft.timezone);
  const isRetroactive = Boolean(draft.effectiveFrom && draft.effectiveFrom < companyToday);
  const isFutureScheduled = Boolean(draft.effectiveFrom && draft.effectiveFrom > companyToday);

  const updateShift = (idx: number, updater: (prev: AttendanceShiftDefinition) => AttendanceShiftDefinition) => {
    setDraft((prev) => {
      const nextShifts = prev.shifts.map((s, i) => (i === idx ? updater(s) : s));
      const defaultStillValid = nextShifts.some((s) => s.shiftId === prev.defaultShiftId);
      return {
        ...prev,
        shifts: nextShifts,
        defaultShiftId: defaultStillValid ? prev.defaultShiftId : nextShifts[0]?.shiftId || '',
      };
    });
  };

  const handleAddShift = () => {
    const nextNum = draft.shifts.length + 1;
    const newShift = createDefaultShiftDefinition({
      shiftId: `SHIFT_${nextNum}`,
      code: `S${nextNum}`,
      name: `Shift ${nextNum}`,
      startTime: '14:00',
      endTime: '22:00',
    });
    setDraft((prev) => ({
      ...prev,
      shifts: [...prev.shifts, newShift],
    }));
  };

  const handleRemoveShift = (idx: number) => {
    if (draft.shifts.length <= 1) return;
    setDraft((prev) => {
      const nextShifts = prev.shifts.filter((_, i) => i !== idx);
      const defaultStillValid = nextShifts.some((s) => s.shiftId === prev.defaultShiftId);
      return {
        ...prev,
        shifts: nextShifts,
        defaultShiftId: defaultStillValid ? prev.defaultShiftId : nextShifts[0]?.shiftId || '',
      };
    });
  };

  const toggleDefaultLocationMode = (mode: LocationType) => {
    setDraft((prev) => {
      const current = prev.geofencePolicy.defaultAllowedLocationModes || [];
      const exists = current.includes(mode);
      const next = exists ? current.filter((m) => m !== mode) : [...current, mode];
      if (next.length === 0) return prev;
      return {
        ...prev,
        geofencePolicy: {
          ...prev.geofencePolicy,
          defaultAllowedLocationModes: next,
        },
      };
    });
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#E4EAF1]">
        <div>
          <h3 className="font-extrabold text-[#172033] text-lg">
            Attendance &amp; Shift Policies (v2.1)
          </h3>
          <p className="text-xs text-[#667085]">
            Immutable versioned policies with multi-shift, overnight, break, overtime, and geofence controls.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {effectiveVersion && (
            <span className="px-2.5 py-1 rounded-full text-[11px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
              Effective: {effectiveVersion.versionId}
            </span>
          )}
          {loading && <span className="text-[11px] font-semibold text-[#667085]">Loading policy...</span>}
        </div>
      </div>

      {!isAdmin && (
        <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-800 font-medium">
          View-only: company attendance policies are managed centrally by Company Admin.
        </div>
      )}

      {loadError && (
        <div className="p-4 rounded-2xl bg-red-50 border border-red-200 text-xs text-red-900 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-red-600 flex-shrink-0 mt-0.5" />
            <div>
              <p className="font-bold">Unable to Load Attendance Policy</p>
              <p className="mt-0.5">{loadError}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onReloadPolicy}
            className="px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 text-white font-bold text-xs inline-flex items-center gap-1.5"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Retry Load</span>
          </button>
        </div>
      )}

      {conflictError && (() => {
        const banner = resolvePolicyPublishConflictGuidance(conflictCode, conflictError);
        return (
          <div className="p-4 rounded-2xl bg-red-50 border border-red-200 text-xs text-red-900 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="w-4 h-4 text-red-600 flex-shrink-0 mt-0.5" />
              <div>
                <p className="font-bold">{banner.title}</p>
                <p className="mt-0.5">{banner.guidance}</p>
              </div>
            </div>
            {banner.showReloadButton && (
              <button
                type="button"
                onClick={onReloadPolicy}
                className="px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 text-white font-bold text-xs inline-flex items-center gap-1.5"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Reload Latest Policy</span>
              </button>
            )}
          </div>
        );
      })()}

      {/* Core & Scheduling Settings */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        <div>
          <label className="text-xs font-bold text-[#172033] block mb-1">
            Company Attendance Timezone
          </label>
          <select
            value={draft.timezone}
            disabled={!isAdmin}
            onChange={(e) => setDraft((p) => ({ ...p, timezone: e.target.value }))}
            className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium disabled:opacity-60"
          >
            {TIMEZONE_OPTIONS.map((tz) => (
              <option key={tz.value} value={tz.value}>
                {tz.label}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="text-xs font-bold text-[#172033] block mb-1">
            Policy Effective From Date
          </label>
          <input
            type="date"
            value={draft.effectiveFrom}
            disabled={!isAdmin}
            onChange={(e) => setDraft((p) => ({ ...p, effectiveFrom: e.target.value }))}
            className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium disabled:opacity-60"
          />
          {isFutureScheduled && (
            <p className="text-[11px] text-blue-700 font-semibold mt-1">
              Scheduled future version: current active policy remains in effect until {draft.effectiveFrom}.
            </p>
          )}
        </div>

        <div>
          <label className="text-xs font-bold text-[#172033] block mb-1">
            Attendance Go-Live Date
          </label>
          <input
            type="date"
            value={draft.attendanceGoLiveDate}
            disabled={!isAdmin}
            onChange={(e) => setDraft((p) => ({ ...p, attendanceGoLiveDate: e.target.value }))}
            className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium disabled:opacity-60"
          />
        </div>

        <div>
          <label className="text-xs font-bold text-[#172033] block mb-1">
            Attendance Cycle Start Day (1–31)
          </label>
          <input
            type="number"
            min={1}
            max={31}
            value={draft.attendanceCycleStartDay}
            disabled={!isAdmin}
            onChange={(e) =>
              setDraft((p) => ({ ...p, attendanceCycleStartDay: Number(e.target.value || 1) }))
            }
            className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium disabled:opacity-60"
          />
        </div>

        <div>
          <label className="text-xs font-bold text-[#172033] block mb-1">
            Absence Cutoff Delay (Minutes, 0–240)
          </label>
          <input
            type="number"
            min={0}
            max={240}
            value={draft.absenceProcessingDelayMinutes}
            disabled={!isAdmin}
            onChange={(e) =>
              setDraft((p) => ({ ...p, absenceProcessingDelayMinutes: Number(e.target.value || 0) }))
            }
            className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium disabled:opacity-60"
          />
        </div>

        <div className="flex items-end pb-1">
          <label className="flex items-center gap-2.5 text-xs font-bold text-[#172033] cursor-pointer">
            <input
              type="checkbox"
              checked={draft.autoCheckout}
              disabled={!isAdmin}
              onChange={(e) => setDraft((p) => ({ ...p, autoCheckout: e.target.checked }))}
              className="w-4 h-4 rounded text-[#123B66]"
            />
            <span>Enable Auto-Checkout Cutoff</span>
          </label>
        </div>
      </div>

      {/* Multi-Shift Controls */}
      <div className="p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h4 className="text-sm font-bold text-[#172033]">Multi-Shift &amp; Default Shift</h4>
            <p className="text-[11px] text-[#667085]">
              Allow employees to work multiple shifts per day (1–3) and select the default shift.
            </p>
          </div>
          {isAdmin && (
            <button
              type="button"
              onClick={handleAddShift}
              className="px-3 py-1.5 rounded-xl bg-[#123B66] hover:bg-[#16497D] text-white text-xs font-bold inline-flex items-center gap-1.5"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Shift</span>
            </button>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <label className="flex items-center gap-2.5 text-xs font-bold text-[#172033] cursor-pointer">
            <input
              type="checkbox"
              checked={draft.allowMultipleShiftsPerDay}
              disabled={!isAdmin}
              onChange={(e) => {
                const checked = e.target.checked;
                setDraft((p) => ({
                  ...p,
                  allowMultipleShiftsPerDay: checked,
                  maxShiftsPerEmployeePerDay: checked ? Math.max(2, p.maxShiftsPerEmployeePerDay) : 1,
                }));
              }}
              className="w-4 h-4 rounded text-[#123B66]"
            />
            <span>Allow Multiple Shifts Per Day</span>
          </label>

          <div>
            <label className="text-xs font-bold text-[#172033] block mb-1">
              Max Shifts Per Employee Per Day (1–3)
            </label>
            <input
              type="number"
              min={1}
              max={3}
              value={draft.allowMultipleShiftsPerDay ? draft.maxShiftsPerEmployeePerDay : 1}
              disabled={!isAdmin || !draft.allowMultipleShiftsPerDay}
              onChange={(e) =>
                setDraft((p) => ({ ...p, maxShiftsPerEmployeePerDay: Number(e.target.value || 1) }))
              }
              className="w-full px-3 py-2 bg-white border border-[#E4EAF1] rounded-xl text-xs font-medium disabled:opacity-60"
            />
          </div>

          <div>
            <label className="text-xs font-bold text-[#172033] block mb-1">Default Shift</label>
            <select
              value={draft.defaultShiftId}
              disabled={!isAdmin}
              onChange={(e) => setDraft((p) => ({ ...p, defaultShiftId: e.target.value }))}
              className="w-full px-3 py-2 bg-white border border-[#E4EAF1] rounded-xl text-xs font-medium disabled:opacity-60"
            >
              {draft.shifts.map((s) => (
                <option key={s.shiftId} value={s.shiftId}>
                  {s.name} ({s.code} · {s.startTime}–{s.endTime})
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Shift Cards */}
        <div className="space-y-4">
          {draft.shifts.map((shift, idx) => (
            <div
              key={`shift_card_${idx}`}
              className="p-4 rounded-2xl bg-white border border-[#E2E8F0] space-y-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#E4EAF1]">
                <div className="flex items-center gap-2">
                  <Clock className="w-4 h-4 text-[#3D78C5]" />
                  <span className="font-bold text-sm text-[#172033]">
                    {shift.name || `Shift ${idx + 1}`}
                  </span>
                  {shift.isOvernight && (
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-50 text-indigo-700 border border-indigo-200">
                      Overnight
                    </span>
                  )}
                </div>
                {isAdmin && draft.shifts.length > 1 && (
                  <button
                    type="button"
                    onClick={() => handleRemoveShift(idx)}
                    className="px-2.5 py-1 rounded-lg text-xs font-semibold text-red-600 hover:bg-red-50 inline-flex items-center gap-1"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Remove</span>
                  </button>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 lg:grid-cols-6 gap-3">
                <div>
                  <label className="text-[11px] font-bold text-[#475467] block mb-1">Shift ID</label>
                  <input
                    type="text"
                    value={shift.shiftId}
                    disabled={!isAdmin}
                    onChange={(e) => updateShift(idx, (s) => ({ ...s, shiftId: e.target.value }))}
                    className="w-full px-2.5 py-1.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-lg text-xs font-mono disabled:opacity-60"
                  />
                </div>
                <div>
                  <label className="text-[11px] font-bold text-[#475467] block mb-1">Code</label>
                  <input
                    type="text"
                    value={shift.code}
                    disabled={!isAdmin}
                    onChange={(e) => updateShift(idx, (s) => ({ ...s, code: e.target.value.toUpperCase() }))}
                    className="w-full px-2.5 py-1.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-lg text-xs font-mono disabled:opacity-60"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="text-[11px] font-bold text-[#475467] block mb-1">Shift Name</label>
                  <input
                    type="text"
                    value={shift.name}
                    disabled={!isAdmin}
                    onChange={(e) => updateShift(idx, (s) => ({ ...s, name: e.target.value }))}
                    className="w-full px-2.5 py-1.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-lg text-xs disabled:opacity-60"
                  />
                </div>
                <div>
                  <label className="text-[11px] font-bold text-[#475467] block mb-1">Start (HH:mm)</label>
                  <input
                    type="time"
                    value={shift.startTime}
                    disabled={!isAdmin}
                    onChange={(e) => updateShift(idx, (s) => ({ ...s, startTime: e.target.value }))}
                    className="w-full px-2.5 py-1.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-lg text-xs disabled:opacity-60"
                  />
                </div>
                <div>
                  <label className="text-[11px] font-bold text-[#475467] block mb-1">End (HH:mm)</label>
                  <input
                    type="time"
                    value={shift.endTime}
                    disabled={!isAdmin}
                    onChange={(e) => updateShift(idx, (s) => ({ ...s, endTime: e.target.value }))}
                    className="w-full px-2.5 py-1.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-lg text-xs disabled:opacity-60"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-center">
                <label className="flex items-center gap-2 text-xs font-semibold text-[#172033] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={shift.isOvernight}
                    disabled={!isAdmin}
                    onChange={(e) => updateShift(idx, (s) => ({ ...s, isOvernight: e.target.checked }))}
                    className="w-4 h-4 rounded"
                  />
                  <span>Overnight Shift (endTime &lt; startTime)</span>
                </label>

                <div>
                  <label className="text-[11px] font-bold text-[#475467] block mb-1">
                    Max Duration (Mins, ≤ 960)
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={960}
                    value={shift.maxShiftDurationMinutes}
                    disabled={!isAdmin}
                    onChange={(e) =>
                      updateShift(idx, (s) => ({
                        ...s,
                        maxShiftDurationMinutes: Number(e.target.value || 600),
                      }))
                    }
                    className="w-full px-2.5 py-1.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-lg text-xs disabled:opacity-60"
                  />
                </div>

                <div>
                  <label className="text-[11px] font-bold text-[#475467] block mb-1">
                    Grace Period (Mins, 0–180)
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={180}
                    value={shift.gracePeriodMinutes}
                    disabled={!isAdmin}
                    onChange={(e) =>
                      updateShift(idx, (s) => ({
                        ...s,
                        gracePeriodMinutes: Number(e.target.value || 0),
                      }))
                    }
                    className="w-full px-2.5 py-1.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-lg text-xs disabled:opacity-60"
                  />
                </div>
              </div>

              {/* Per-shift Working Hour Thresholds, Break Policy, Overtime Policy */}
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-3 pt-2 border-t border-[#E4EAF1]">
                {/* Working Hour Thresholds */}
                <div className="p-3 rounded-xl bg-[#F8FAFC] border border-[#E4EAF1] space-y-2">
                  <label className="flex items-center gap-2 text-xs font-bold text-[#172033]">
                    <input
                      type="checkbox"
                      checked={shift.workingHourThresholds.enabled}
                      disabled={!isAdmin}
                      onChange={(e) =>
                        updateShift(idx, (s) => ({
                          ...s,
                          workingHourThresholds: { ...s.workingHourThresholds, enabled: e.target.checked },
                        }))
                      }
                      className="w-4 h-4 rounded"
                    />
                    <span>Working-Hour Thresholds</span>
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="text-[10px] font-semibold text-[#667085] block">Full Day (m)</label>
                      <input
                        type="number"
                        min={0}
                        value={shift.workingHourThresholds.fullDayMinMinutes}
                        disabled={!isAdmin || !shift.workingHourThresholds.enabled}
                        onChange={(e) =>
                          updateShift(idx, (s) => ({
                            ...s,
                            workingHourThresholds: {
                              ...s.workingHourThresholds,
                              fullDayMinMinutes: Number(e.target.value || 0),
                            },
                          }))
                        }
                        className="w-full px-2 py-1 bg-white border border-[#E4EAF1] rounded text-xs disabled:opacity-60"
                      />
                    </div>
                    <div>
                      <label className="text-[10px] font-semibold text-[#667085] block">Half Day (m)</label>
                      <input
                        type="number"
                        min={0}
                        value={shift.workingHourThresholds.halfDayMinMinutes}
                        disabled={!isAdmin || !shift.workingHourThresholds.enabled}
                        onChange={(e) =>
                          updateShift(idx, (s) => ({
                            ...s,
                            workingHourThresholds: {
                              ...s.workingHourThresholds,
                              halfDayMinMinutes: Number(e.target.value || 0),
                            },
                          }))
                        }
                        className="w-full px-2 py-1 bg-white border border-[#E4EAF1] rounded text-xs disabled:opacity-60"
                      />
                    </div>
                  </div>
                </div>

                {/* Break Policy */}
                <div className="p-3 rounded-xl bg-[#F8FAFC] border border-[#E4EAF1] space-y-2">
                  <div className="text-xs font-bold text-[#172033]">Break Policy</div>
                  <select
                    value={shift.breakPolicy.mode}
                    disabled={!isAdmin}
                    onChange={(e) =>
                      updateShift(idx, (s) => ({
                        ...s,
                        breakPolicy: { ...s.breakPolicy, mode: e.target.value as AttendanceBreakMode },
                      }))
                    }
                    className="w-full px-2 py-1 bg-white border border-[#E4EAF1] rounded text-xs disabled:opacity-60"
                  >
                    <option value="none">None</option>
                    <option value="auto_deduct">Auto-Deduct</option>
                    <option value="punch_tracked">Punch-Tracked</option>
                  </select>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="text-[10px] font-semibold text-[#667085] block">Unpaid (m)</label>
                      <input
                        type="number"
                        min={0}
                        max={240}
                        value={shift.breakPolicy.unpaidBreakMinutes}
                        disabled={!isAdmin || shift.breakPolicy.mode === 'none'}
                        onChange={(e) =>
                          updateShift(idx, (s) => ({
                            ...s,
                            breakPolicy: { ...s.breakPolicy, unpaidBreakMinutes: Number(e.target.value || 0) },
                          }))
                        }
                        className="w-full px-2 py-1 bg-white border border-[#E4EAF1] rounded text-xs disabled:opacity-60"
                      />
                    </div>
                    <div>
                      <label className="text-[10px] font-semibold text-[#667085] block">Max Breaks</label>
                      <input
                        type="number"
                        min={1}
                        max={10}
                        value={shift.breakPolicy.maxBreaksPerShift ?? ''}
                        placeholder="∞"
                        disabled={!isAdmin || shift.breakPolicy.mode !== 'punch_tracked'}
                        onChange={(e) =>
                          updateShift(idx, (s) => ({
                            ...s,
                            breakPolicy: {
                              ...s.breakPolicy,
                              maxBreaksPerShift: e.target.value ? Number(e.target.value) : null,
                            },
                          }))
                        }
                        className="w-full px-2 py-1 bg-white border border-[#E4EAF1] rounded text-xs disabled:opacity-60"
                      />
                    </div>
                  </div>
                  <label className="flex items-center gap-2 text-[11px] font-medium text-[#475467]">
                    <input
                      type="checkbox"
                      checked={shift.breakPolicy.requireLocationOnBreak}
                      disabled={!isAdmin || shift.breakPolicy.mode !== 'punch_tracked'}
                      onChange={(e) =>
                        updateShift(idx, (s) => ({
                          ...s,
                          breakPolicy: { ...s.breakPolicy, requireLocationOnBreak: e.target.checked },
                        }))
                      }
                      className="w-3.5 h-3.5 rounded"
                    />
                    <span>Require GPS on Break</span>
                  </label>
                </div>

                {/* Overtime Policy */}
                <div className="p-3 rounded-xl bg-[#F8FAFC] border border-[#E4EAF1] space-y-2">
                  <label className="flex items-center gap-2 text-xs font-bold text-[#172033]">
                    <input
                      type="checkbox"
                      checked={shift.overtimePolicy.enabled}
                      disabled={!isAdmin}
                      onChange={(e) =>
                        updateShift(idx, (s) => ({
                          ...s,
                          overtimePolicy: { ...s.overtimePolicy, enabled: e.target.checked },
                        }))
                      }
                      className="w-4 h-4 rounded"
                    />
                    <span>Overtime Policy</span>
                  </label>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <div>
                      <label className="text-[10px] font-semibold text-[#667085] block">Min OT (m)</label>
                      <input
                        type="number"
                        min={0}
                        value={shift.overtimePolicy.minOvertimeMinutes}
                        disabled={!isAdmin || !shift.overtimePolicy.enabled}
                        onChange={(e) =>
                          updateShift(idx, (s) => ({
                            ...s,
                            overtimePolicy: {
                              ...s.overtimePolicy,
                              minOvertimeMinutes: Number(e.target.value || 0),
                            },
                          }))
                        }
                        className="w-full px-2 py-1 bg-white border border-[#E4EAF1] rounded text-xs disabled:opacity-60"
                      />
                    </div>
                    <div>
                      <label className="text-[10px] font-semibold text-[#667085] block">Round (m)</label>
                      <input
                        type="number"
                        min={1}
                        value={shift.overtimePolicy.roundingMinutes}
                        disabled={!isAdmin || !shift.overtimePolicy.enabled}
                        onChange={(e) =>
                          updateShift(idx, (s) => ({
                            ...s,
                            overtimePolicy: {
                              ...s.overtimePolicy,
                              roundingMinutes: Math.max(1, Number(e.target.value || 1)),
                            },
                          }))
                        }
                        className="w-full px-2 py-1 bg-white border border-[#E4EAF1] rounded text-xs disabled:opacity-60"
                      />
                    </div>
                    <div>
                      <label className="text-[10px] font-semibold text-[#667085] block">Cap (m)</label>
                      <input
                        type="number"
                        min={0}
                        value={shift.overtimePolicy.maxDailyOvertimeMinutes ?? ''}
                        placeholder="∞"
                        disabled={!isAdmin || !shift.overtimePolicy.enabled}
                        onChange={(e) =>
                          updateShift(idx, (s) => ({
                            ...s,
                            overtimePolicy: {
                              ...s.overtimePolicy,
                              maxDailyOvertimeMinutes: e.target.value ? Number(e.target.value) : null,
                            },
                          }))
                        }
                        className="w-full px-2 py-1 bg-white border border-[#E4EAF1] rounded text-xs disabled:opacity-60"
                      />
                    </div>
                  </div>
                  <label className="flex items-center gap-2 text-[11px] font-medium text-[#475467]">
                    <input
                      type="checkbox"
                      checked={shift.overtimePolicy.requiresApproval}
                      disabled={!isAdmin || !shift.overtimePolicy.enabled}
                      onChange={(e) =>
                        updateShift(idx, (s) => ({
                          ...s,
                          overtimePolicy: { ...s.overtimePolicy, requiresApproval: e.target.checked },
                        }))
                      }
                      className="w-3.5 h-3.5 rounded"
                    />
                    <span>Requires Manager/Admin Approval</span>
                  </label>
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Day Thresholds, Late & Early Departure, Geofence */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] space-y-3">
          <h4 className="text-sm font-bold text-[#172033]">Day Thresholds, Late &amp; Early Departure</h4>
          <label className="flex items-center gap-2 text-xs font-bold text-[#172033]">
            <input
              type="checkbox"
              checked={draft.dayWorkingHourThresholds.enabled}
              disabled={!isAdmin}
              onChange={(e) =>
                setDraft((p) => ({
                  ...p,
                  dayWorkingHourThresholds: { ...p.dayWorkingHourThresholds, enabled: e.target.checked },
                }))
              }
              className="w-4 h-4 rounded"
            />
            <span>Enable Day-Level Working-Hour Thresholds</span>
          </label>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-[11px] font-semibold text-[#475467] block mb-1">Full Day (Mins)</label>
              <input
                type="number"
                min={0}
                value={draft.dayWorkingHourThresholds.fullDayMinMinutes}
                disabled={!isAdmin || !draft.dayWorkingHourThresholds.enabled}
                onChange={(e) =>
                  setDraft((p) => ({
                    ...p,
                    dayWorkingHourThresholds: {
                      ...p.dayWorkingHourThresholds,
                      fullDayMinMinutes: Number(e.target.value || 0),
                    },
                  }))
                }
                className="w-full px-2.5 py-1.5 bg-white border border-[#E4EAF1] rounded-lg text-xs disabled:opacity-60"
              />
            </div>
            <div>
              <label className="text-[11px] font-semibold text-[#475467] block mb-1">Half Day (Mins)</label>
              <input
                type="number"
                min={0}
                value={draft.dayWorkingHourThresholds.halfDayMinMinutes}
                disabled={!isAdmin || !draft.dayWorkingHourThresholds.enabled}
                onChange={(e) =>
                  setDraft((p) => ({
                    ...p,
                    dayWorkingHourThresholds: {
                      ...p.dayWorkingHourThresholds,
                      halfDayMinMinutes: Number(e.target.value || 0),
                    },
                  }))
                }
                className="w-full px-2.5 py-1.5 bg-white border border-[#E4EAF1] rounded-lg text-xs disabled:opacity-60"
              />
            </div>
          </div>

          <label className="flex items-center gap-2 text-xs font-bold text-[#172033] pt-1">
            <input
              type="checkbox"
              checked={draft.latePolicy.countTowardsReporting}
              disabled={!isAdmin}
              onChange={(e) =>
                setDraft((p) => ({ ...p, latePolicy: { countTowardsReporting: e.target.checked } }))
              }
              className="w-4 h-4 rounded"
            />
            <span>Count Late Arrivals Towards Reporting</span>
          </label>

          <div className="pt-2 border-t border-[#E4EAF1] space-y-2">
            <label className="flex items-center gap-2 text-xs font-bold text-[#172033]">
              <input
                type="checkbox"
                checked={draft.earlyDeparturePolicy.enabled}
                disabled={!isAdmin}
                onChange={(e) =>
                  setDraft((p) => ({
                    ...p,
                    earlyDeparturePolicy: { ...p.earlyDeparturePolicy, enabled: e.target.checked },
                  }))
                }
                className="w-4 h-4 rounded"
              />
              <span>Enable Early Departure Policy</span>
            </label>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-[11px] font-semibold text-[#475467] block mb-1">Action Mode</label>
                <select
                  value={draft.earlyDeparturePolicy.mode}
                  disabled={!isAdmin || !draft.earlyDeparturePolicy.enabled}
                  onChange={(e) =>
                    setDraft((p) => ({
                      ...p,
                      earlyDeparturePolicy: {
                        ...p.earlyDeparturePolicy,
                        mode: e.target.value as AttendanceEarlyDepartureMode,
                      },
                    }))
                  }
                  className="w-full px-2.5 py-1.5 bg-white border border-[#E4EAF1] rounded-lg text-xs disabled:opacity-60"
                >
                  <option value="flag_only">Flag Only</option>
                  <option value="half_day">Mark Half Day</option>
                </select>
              </div>
              <div>
                <label className="text-[11px] font-semibold text-[#475467] block mb-1">
                  Tolerance (Mins, 0–180)
                </label>
                <input
                  type="number"
                  min={0}
                  max={180}
                  value={draft.earlyDeparturePolicy.toleranceMinutes}
                  disabled={!isAdmin || !draft.earlyDeparturePolicy.enabled}
                  onChange={(e) =>
                    setDraft((p) => ({
                      ...p,
                      earlyDeparturePolicy: {
                        ...p.earlyDeparturePolicy,
                        toleranceMinutes: Number(e.target.value || 0),
                      },
                    }))
                  }
                  className="w-full px-2.5 py-1.5 bg-white border border-[#E4EAF1] rounded-lg text-xs disabled:opacity-60"
                />
              </div>
            </div>
          </div>
        </div>

        {/* Geofence & Location Modes */}
        <div className="p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] space-y-3">
          <h4 className="text-sm font-bold text-[#172033]">Geofence &amp; Location Policy</h4>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-[11px] font-semibold text-[#475467] block mb-1">
                Geofence Radius (m, 50–50000)
              </label>
              <input
                type="number"
                min={50}
                max={50000}
                value={draft.geofencePolicy.geofenceRadiusMeters}
                disabled={!isAdmin}
                onChange={(e) =>
                  setDraft((p) => ({
                    ...p,
                    geofencePolicy: { ...p.geofencePolicy, geofenceRadiusMeters: Number(e.target.value || 250) },
                  }))
                }
                className="w-full px-2.5 py-1.5 bg-white border border-[#E4EAF1] rounded-lg text-xs disabled:opacity-60"
              />
            </div>
            <div>
              <label className="text-[11px] font-semibold text-[#475467] block mb-1">
                Max GPS Accuracy (m, 10–5000)
              </label>
              <input
                type="number"
                min={10}
                max={5000}
                value={draft.geofencePolicy.maxGpsAccuracyMeters}
                disabled={!isAdmin}
                onChange={(e) =>
                  setDraft((p) => ({
                    ...p,
                    geofencePolicy: { ...p.geofencePolicy, maxGpsAccuracyMeters: Number(e.target.value || 250) },
                  }))
                }
                className="w-full px-2.5 py-1.5 bg-white border border-[#E4EAF1] rounded-lg text-xs disabled:opacity-60"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <label className="flex items-center gap-2 text-xs font-bold text-[#172033]">
              <input
                type="checkbox"
                checked={draft.geofencePolicy.enforceOfficeGeofence}
                disabled={!isAdmin}
                onChange={(e) =>
                  setDraft((p) => ({
                    ...p,
                    geofencePolicy: { ...p.geofencePolicy, enforceOfficeGeofence: e.target.checked },
                  }))
                }
                className="w-4 h-4 rounded"
              />
              <span>Enforce Office Geofence</span>
            </label>
            <label className="flex items-center gap-2 text-xs font-bold text-[#172033]">
              <input
                type="checkbox"
                checked={draft.geofencePolicy.allowRestrictedFieldWork}
                disabled={!isAdmin}
                onChange={(e) =>
                  setDraft((p) => ({
                    ...p,
                    geofencePolicy: { ...p.geofencePolicy, allowRestrictedFieldWork: e.target.checked },
                  }))
                }
                className="w-4 h-4 rounded"
              />
              <span>Allow Restricted Field Work</span>
            </label>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-[11px] font-semibold text-[#475467] block mb-1">Office Latitude</label>
              <input
                type="number"
                step="any"
                value={draft.geofencePolicy.officeLatitude ?? ''}
                placeholder="e.g. 13.0827"
                disabled={!isAdmin}
                onChange={(e) =>
                  setDraft((p) => ({
                    ...p,
                    geofencePolicy: {
                      ...p.geofencePolicy,
                      officeLatitude: e.target.value ? Number(e.target.value) : null,
                    },
                  }))
                }
                className="w-full px-2.5 py-1.5 bg-white border border-[#E4EAF1] rounded-lg text-xs disabled:opacity-60"
              />
            </div>
            <div>
              <label className="text-[11px] font-semibold text-[#475467] block mb-1">Office Longitude</label>
              <input
                type="number"
                step="any"
                value={draft.geofencePolicy.officeLongitude ?? ''}
                placeholder="e.g. 80.2707"
                disabled={!isAdmin}
                onChange={(e) =>
                  setDraft((p) => ({
                    ...p,
                    geofencePolicy: {
                      ...p.geofencePolicy,
                      officeLongitude: e.target.value ? Number(e.target.value) : null,
                    },
                  }))
                }
                className="w-full px-2.5 py-1.5 bg-white border border-[#E4EAF1] rounded-lg text-xs disabled:opacity-60"
              />
            </div>
          </div>

          <div>
            <span className="text-[11px] font-bold text-[#475467] block mb-1.5">
              Default Allowed Location Modes
            </span>
            <div className="flex flex-wrap gap-2">
              {ALL_LOCATION_MODES.map((mode) => {
                const active = draft.geofencePolicy.defaultAllowedLocationModes?.includes(mode);
                return (
                  <button
                    key={mode}
                    type="button"
                    disabled={!isAdmin}
                    onClick={() => toggleDefaultLocationMode(mode)}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition-colors ${
                      active
                        ? 'bg-[#123B66] text-white border-[#123B66]'
                        : 'bg-white text-[#475467] border-[#CBD5E1]'
                    } disabled:opacity-60`}
                  >
                    {mode}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {/* Change Reason & Retroactive Confirmation */}
      {isAdmin && (
        <div className="p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] space-y-3">
          <div>
            <label className="text-xs font-bold text-[#172033] block mb-1">
              Policy Change Reason <span className="text-red-600">*</span> (minimum 5 characters)
            </label>
            <input
              type="text"
              value={draft.changeReason}
              onChange={(e) => setDraft((p) => ({ ...p, changeReason: e.target.value }))}
              placeholder="e.g. Enabled night shift and punch-tracked break policy"
              className="w-full px-3 py-2 bg-white border border-[#E4EAF1] rounded-xl text-xs sm:text-sm focus:outline-none focus:border-[#3D78C5]"
            />
          </div>
          {isRetroactive && (
            <label className="flex items-start gap-2.5 p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 cursor-pointer">
              <input
                type="checkbox"
                checked={draft.confirmRetroactive}
                onChange={(e) => setDraft((p) => ({ ...p, confirmRetroactive: e.target.checked }))}
                className="mt-0.5 w-4 h-4 rounded text-amber-600"
              />
              <span>
                <strong>Retroactive Policy Confirmation:</strong> I confirm publishing rules effective{' '}
                <span className="font-mono">{draft.effectiveFrom}</span>. Finalized payroll and payouts will not be silently altered.
              </span>
            </label>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <span className="text-[11px] text-[#667085]">
              Expected Active Version:{' '}
              <span className="font-mono font-semibold text-[#172033]">
                {pointer?.activeVersionId || 'None (initial v2.1 publish)'}
              </span>
            </span>
            <button
              type="button"
              disabled={saving || Boolean(loadError)}
              onClick={onPublish}
              className="px-4 py-2 rounded-xl bg-[#0F2D52] hover:bg-[#163F73] text-white text-xs font-bold inline-flex items-center gap-2 disabled:opacity-60"
            >
              <ShieldCheck className="w-4 h-4" />
              <span>{saving ? 'Publishing...' : 'Publish Immutable Policy Version'}</span>
            </button>
          </div>
        </div>
      )}

      {/* Read-Only Policy Version Archive */}
      <div className="pt-4 border-t border-[#E4EAF1] space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Calendar className="w-4 h-4 text-[#123B66]" />
            <h4 className="text-sm font-bold text-[#172033]">
              Immutable Policy Version Archive ({versions.length})
            </h4>
          </div>
          {scheduledFutureVersions.length > 0 && (
            <span className="text-[11px] font-bold text-blue-700">
              {scheduledFutureVersions.length} scheduled future version(s)
            </span>
          )}
        </div>

        {versions.length === 0 ? (
          <p className="text-xs text-[#667085] bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl p-3">
            No immutable v2.1 policy versions published yet. Saving above will publish the initial version without altering legacy attendance records.
          </p>
        ) : (
          <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
            {versions.map((v) => {
              const badgeType = classifyPolicyVersionStatus(v, effectiveVersion?.versionId, companyToday);
              return (
                <div
                  key={v.versionId}
                  className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 rounded-xl bg-[#F8FAFC] border border-[#E4EAF1] text-xs"
                >
                  <div className="space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono font-bold text-[#172033]">{v.versionId}</span>
                      {badgeType === 'Effective' && (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800">
                          Current Effective
                        </span>
                      )}
                      {badgeType === 'Scheduled' && (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-blue-100 text-blue-800">
                          Scheduled (Future)
                        </span>
                      )}
                      {badgeType === 'Historical' && (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-200 text-slate-700">
                          Historical (Read-Only)
                        </span>
                      )}
                      {v.isRetroactive && (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800">
                          Retroactive
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-[#475467]">
                      Effective: <span className="font-mono font-semibold">{v.effectiveFrom}</span> ·{' '}
                      {v.shifts?.length || 0} shift(s) · {v.timezone} · Reason: {v.changeReason}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setInspectedVersion(v)}
                    className="px-3 py-1.5 rounded-lg bg-white border border-[#CBD5E1] hover:bg-[#EAF2FB] text-[#123B66] font-semibold text-[11px] inline-flex items-center gap-1.5"
                  >
                    <Eye className="w-3.5 h-3.5" />
                    <span>Inspect Snapshot</span>
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Strictly Read-Only Snapshot Modal */}
      {inspectedVersion &&
        typeof document !== 'undefined' &&
        createPortal(
          <div className="fixed inset-0 z-[70] bg-black/45 backdrop-blur-sm flex items-center justify-center p-4 pb-24 sm:pb-4">
            <div className="bg-white rounded-3xl p-6 max-w-2xl w-full max-h-[calc(100vh-7rem)] sm:max-h-[90vh] overflow-y-auto border border-[#E4EAF1] shadow-xl space-y-4">
              <div className="flex items-start justify-between gap-3 pb-3 border-b border-[#E4EAF1]">
                <div>
                  <h4 className="font-extrabold text-base text-[#172033]">
                    Immutable Policy Snapshot (Read-Only)
                  </h4>
                  <p className="text-xs font-mono text-[#667085] mt-0.5">{inspectedVersion.versionId}</p>
                </div>
                <button
                  type="button"
                  onClick={() => setInspectedVersion(null)}
                  className="p-1.5 rounded-full bg-[#F8FAFC] text-[#667085] hover:bg-[#EAF2FB]"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs">
                <div className="p-2.5 rounded-xl bg-[#F8FAFC] border border-[#E4EAF1]">
                  <span className="text-[10px] text-[#667085] block">Effective From</span>
                  <span className="font-mono font-bold text-[#172033]">{inspectedVersion.effectiveFrom}</span>
                </div>
                <div className="p-2.5 rounded-xl bg-[#F8FAFC] border border-[#E4EAF1]">
                  <span className="text-[10px] text-[#667085] block">Timezone</span>
                  <span className="font-mono font-bold text-[#172033]">{inspectedVersion.timezone}</span>
                </div>
                <div className="p-2.5 rounded-xl bg-[#F8FAFC] border border-[#E4EAF1]">
                  <span className="text-[10px] text-[#667085] block">Multi-Shift</span>
                  <span className="font-bold text-[#172033]">
                    {inspectedVersion.allowMultipleShiftsPerDay
                      ? `Enabled (max ${inspectedVersion.maxShiftsPerEmployeePerDay})`
                      : 'Disabled (1)'}
                  </span>
                </div>
                <div className="p-2.5 rounded-xl bg-[#F8FAFC] border border-[#E4EAF1] col-span-2 sm:col-span-3">
                  <span className="text-[10px] text-[#667085] block">Change Reason &amp; Audit</span>
                  <span className="text-[#172033] font-medium">
                    {inspectedVersion.changeReason} — Published by {inspectedVersion.createdBy} at{' '}
                    {inspectedVersion.createdAt}
                  </span>
                </div>
              </div>

              <div className="space-y-2">
                <h5 className="text-xs font-bold text-[#172033]">
                  Shifts ({inspectedVersion.shifts?.length || 0})
                </h5>
                <div className="space-y-2">
                  {(inspectedVersion.shifts || []).map((s) => (
                    <div
                      key={s.shiftId}
                      className="p-3 rounded-xl bg-[#F8FAFC] border border-[#E4EAF1] text-xs space-y-1"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 font-bold text-[#172033]">
                        <span>
                          {s.name} ({s.code})
                        </span>
                        <span className="font-mono">
                          {s.startTime}–{s.endTime} {s.isOvernight ? '(Overnight)' : ''}
                        </span>
                      </div>
                      <div className="text-[11px] text-[#475467]">
                        Max {s.maxShiftDurationMinutes}m · Grace {s.gracePeriodMinutes}m · Break:{' '}
                        {s.breakPolicy.mode} ({s.breakPolicy.unpaidBreakMinutes}m) · OT:{' '}
                        {s.overtimePolicy.enabled ? `On (min ${s.overtimePolicy.minOvertimeMinutes}m)` : 'Off'}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="flex justify-end pt-2 border-t border-[#E4EAF1]">
                <button
                  type="button"
                  onClick={() => setInspectedVersion(null)}
                  className="px-4 py-2 rounded-xl bg-[#0F2D52] text-white text-xs font-bold"
                >
                  Close Snapshot
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
};
