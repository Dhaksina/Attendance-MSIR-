import React, { useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Coffee,
  Compass,
  Crosshair,
  ExternalLink,
  Loader2,
  LogIn,
  LogOut,
  MapPin,
  ShieldCheck,
} from 'lucide-react';
import { useAttendance } from '../../context/AttendanceContext';
import { useAuth } from '../../context/AuthContext';
import { LocationMarkingModal } from './LocationMarkingModal';
import { resolvePolicyForDate } from '../../utils/attendanceStatusEngine';
import { resolveAttendanceCardStatus } from '../../utils/attendanceShiftHelpers';
import { getCompanyDateString, IST_TIMEZONE } from '../../utils/dateUtils';
import { StatusBadge } from '../ui';

export interface AttendanceCardProps {
  variant?: 'hero' | 'compact';
  secondaryAction?: React.ReactNode;
}

function formatTime24To12(hhmm: string): string {
  const parts = String(hhmm || '').split(':');
  const h = Number(parts[0]);
  const m = Number(parts[1] ?? 0);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return hhmm;
  const suffix = h >= 12 ? 'PM' : 'AM';
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  return `${String(hour12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${suffix}`;
}

function computeGraceCutoffTime(shiftStart: string, graceMinutes: number): string {
  const parts = String(shiftStart || '09:00').split(':');
  const h = Number(parts[0]);
  const m = Number(parts[1] ?? 0);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return formatTime24To12(shiftStart);
  const total = h * 60 + m + (Number.isFinite(graceMinutes) ? graceMinutes : 0);
  const cutoffH = Math.floor(total / 60) % 24;
  const cutoffM = total % 60;
  return formatTime24To12(`${String(cutoffH).padStart(2, '0')}:${String(cutoffM).padStart(2, '0')}`);
}

export const AttendanceCard: React.FC<AttendanceCardProps> = ({
  variant = 'hero',
  secondaryAction,
}) => {
  const { user } = useAuth();
  const {
    attendanceHistory = [],
    isCheckedIn,
    isCheckedOut,
    checkInTime,
    checkOutTime,
    workingDuration,
    checkInLocation,
    checkOutLocation,
    isTrackingLocation,
    locationError,
    attendanceCalendarPolicy,
    activeV21Policy,
    applicableShifts = [],
    requiresExplicitShiftSelection,
    hasNoValidShiftAssignment,
    selectedShiftId,
    setSelectedShiftId,
    todayShiftRecords = [],
    selectedShiftRecord,
    activeBreakId,
    todayBreaks = [],
    totalBreakMinutes,
    isBreakLoading,
    startBreak,
    endBreak,
    checkIn,
    checkOut,
  } = useAttendance();

  const [isLocationModalOpen, setIsLocationModalOpen] = useState<boolean>(false);
  const [locationModalMode, setLocationModalMode] = useState<'check-in' | 'check-out'>('check-in');
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);

  const companyTz = attendanceCalendarPolicy?.timezone || IST_TIMEZONE;
  const todayIso = getCompanyDateString(companyTz);
  const effectivePolicy = useMemo(
    () => resolvePolicyForDate(attendanceCalendarPolicy, todayIso),
    [attendanceCalendarPolicy, todayIso]
  );

  const selectedShift = useMemo(
    () =>
      applicableShifts.find((s) => s.shiftId === selectedShiftId) ||
      (applicableShifts.length === 1 ? applicableShifts[0] : null),
    [applicableShifts, selectedShiftId]
  );

  const activeShiftStart = selectedShift?.startTime || effectivePolicy.shiftStart;
  const activeShiftEnd = selectedShift?.endTime || effectivePolicy.shiftEnd;
  const activeShiftGrace = selectedShift?.gracePeriodMinutes ?? effectivePolicy.gracePeriodMinutes;

  const shiftStartLabel = formatTime24To12(activeShiftStart);
  const shiftEndLabel = formatTime24To12(activeShiftEnd);
  const graceCutoffLabel = computeGraceCutoffTime(activeShiftStart, activeShiftGrace);

  const breakMode = selectedShift?.breakPolicy?.mode;
  const isBreakControlVisible = breakMode === 'punch_tracked';
  const maxBreaksPerShift = selectedShift?.breakPolicy?.maxBreaksPerShift ?? null;
  const maxBreaksReached =
    !activeBreakId && maxBreaksPerShift !== null && todayBreaks.length >= maxBreaksPerShift;
  const shiftSelectionMissing =
    (requiresExplicitShiftSelection && !selectedShiftId) || hasNoValidShiftAssignment;

  // Strict tenant-aware location label: never hardcode MSIR/Chromepet/Tambaram
  const configuredLocationLabel =
    checkInLocation?.siteName ||
    checkInLocation?.city ||
    user?.assignedGeofence?.trim() ||
    user?.workLocation?.trim() ||
    'Assigned Work Location';

  const todayRecord = useMemo(() => {
    if (selectedShiftRecord) return selectedShiftRecord;
    if (applicableShifts.length > 1) return undefined;
    const empId = (user?.employeeId || '').trim().toLowerCase();
    return attendanceHistory.find(
      (r) =>
        r.date === todayIso &&
        r.recordKind !== 'multi_shift_rollup' &&
        (!empId || r.employeeId?.trim().toLowerCase() === empId)
    );
  }, [selectedShiftRecord, applicableShifts.length, attendanceHistory, todayIso, user?.employeeId]);

  const {
    label: currentStatusLabel,
    tone: currentStatusTone,
    isBelowMinHoursAbsent: isZeroMinuteAbsent,
  } = resolveAttendanceCardStatus({
    isCheckedIn,
    isCheckedOut,
    todayRecordStatus: todayRecord?.status,
  });

  const handlePrimaryPunch = async () => {
    if (isTrackingLocation || isBreakLoading) return;
    setActionError(null);
    setActionSuccess(null);
    try {
      if (!isCheckedIn) {
        await checkIn();
        setActionSuccess('Check-in recorded successfully.');
      } else if (!isCheckedOut) {
        await checkOut();
        setActionSuccess('Check-out recorded successfully.');
      }
    } catch (err: any) {
      setActionError(err?.message || 'Unable to record attendance.');
    }
  };

  const handleBreakToggle = async () => {
    if (isBreakLoading || isTrackingLocation || !isCheckedIn || isCheckedOut) return;
    setActionError(null);
    setActionSuccess(null);
    try {
      if (activeBreakId) {
        await endBreak();
        setActionSuccess('Break ended successfully.');
      } else {
        await startBreak();
        setActionSuccess('Break started successfully.');
      }
    } catch (err: any) {
      setActionError(err?.message || 'Unable to record break punch.');
    }
  };

  const visibleError = actionError || locationError;

  const locationModal = (
    <LocationMarkingModal
      isOpen={isLocationModalOpen}
      onClose={() => setIsLocationModalOpen(false)}
      mode={locationModalMode}
      onConfirm={async (loc) => {
        setActionError(null);
        setActionSuccess(null);
        if (locationModalMode === 'check-out') {
          await checkOut(loc);
          setActionSuccess('Check-out recorded with pinned location.');
        } else {
          await checkIn(loc);
          setActionSuccess('Check-in recorded with pinned location.');
        }
      }}
      initialLocation={
        locationModalMode === 'check-out' ? checkOutLocation || checkInLocation : checkInLocation
      }
      employeeName={user?.name || 'Employee'}
      geofenceEnabled={user?.geofenceEnabled}
      fieldWorkAuthorized={user?.fieldWorkAuthorized}
      assignedGeofence={user?.assignedGeofence}
      workLocation={user?.workLocation}
      geofencePolicy={activeV21Policy?.geofencePolicy || null}
    />
  );

  // =========================================================================
  // COMPACT HORIZONTAL VARIANT (Manager Dashboard: ~72–100px desktop height)
  // =========================================================================
  if (variant === 'compact') {
    return (
      <section
        aria-label="Personal attendance punch bar"
        className="bg-white rounded-[12px] border border-[#E2E8F0] px-4 py-3 sm:px-5 sm:py-3.5 shadow-soft-xs space-y-2.5"
      >
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          {/* Left: Shift & Status */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 min-w-0">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-[8px] bg-[#EFF6FF] text-[#0F2D52] flex items-center justify-center shrink-0">
                <Clock className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-[13px] font-semibold text-[#0F172A]">My Attendance</span>
                  <StatusBadge label={currentStatusLabel} tone={currentStatusTone} />
                </div>
                <p className="text-[11px] text-[#5B6B7F] mt-0.5">
                  Shift: <strong className="text-[#0F172A]">{selectedShift ? `${selectedShift.name} (` : ''}{shiftStartLabel} – {shiftEndLabel}{selectedShift ? ')' : ''}</strong>
                  <span className="hidden sm:inline"> · Grace cutoff {graceCutoffLabel}</span>
                </p>
                {applicableShifts.length > 1 && (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] font-semibold text-[#475569]">Select Shift:</span>
                    {applicableShifts.map((s) => {
                      const rec = todayShiftRecords.find((r) => r.shiftId === s.shiftId);
                      const isSel = selectedShiftId === s.shiftId;
                      return (
                        <button
                          key={s.shiftId}
                          type="button"
                          onClick={() => {
                            setActionError(null);
                            setSelectedShiftId(s.shiftId);
                          }}
                          className={`px-2 py-1 rounded-md text-[11px] font-semibold border transition-colors ${isSel
                            ? 'bg-[#0F2D52] text-white border-[#0F2D52]'
                            : 'bg-[#F8FAFC] text-[#334155] border-[#CBD5E1] hover:bg-[#EFF6FF]'
                            }`}
                        >
                          {s.name} ({s.startTime}–{s.endTime})
                          {rec?.checkOut ? ' · Done' : rec?.checkIn ? ' · Active' : ''}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>

            {/* Compact Check-in / Check-out timestamps */}
            <div className="flex items-center gap-4 pl-0 lg:pl-4 lg:border-l lg:border-[#E2E8F0] text-xs">
              <div>
                <span className="text-[10px] uppercase tracking-wider font-semibold text-[#5B6B7F] block">
                  Check In
                </span>
                <span className="font-semibold text-[#0F172A] tabular-nums">
                  {checkInTime || '--:--'}
                </span>
              </div>
              <div>
                <span className="text-[10px] uppercase tracking-wider font-semibold text-[#5B6B7F] block">
                  Check Out
                </span>
                <span className="font-semibold text-[#0F172A] tabular-nums">
                  {checkOutTime || '--:--'}
                </span>
              </div>
              {isCheckedIn && (
                <div className="hidden sm:block">
                  <span className="text-[10px] uppercase tracking-wider font-semibold text-[#5B6B7F] block">
                    Duration
                  </span>
                  <span className="font-semibold text-[#0F2D52] tabular-nums">
                    {workingDuration}
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* Right: Single Primary Action + Secondary Map Pin */}
          <div className="flex items-center gap-2 shrink-0">
            {!isCheckedOut && (
              <button
                type="button"
                onClick={() => {
                  setActionError(null);
                  setLocationModalMode(!isCheckedIn ? 'check-in' : 'check-out');
                  setIsLocationModalOpen(true);
                }}
                disabled={
                  isTrackingLocation ||
                  isBreakLoading ||
                  shiftSelectionMissing ||
                  (isCheckedIn && Boolean(activeBreakId))
                }
                className="min-h-[44px] px-3 py-2 rounded-[8px] border border-[#CBD5E1] bg-white text-xs font-semibold text-[#475569] hover:bg-[#F1F5F9] hover:text-[#0F172A] inline-flex items-center gap-1.5 transition-colors disabled:opacity-60"
                title="Pinpoint location on map before punching"
              >
                <MapPin className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Pin Location</span>
              </button>
            )}

            {!isCheckedIn ? (
              <button
                type="button"
                onClick={() => void handlePrimaryPunch()}
                disabled={isTrackingLocation || shiftSelectionMissing}
                className="min-h-[44px] px-4 py-2 rounded-[8px] bg-[#0F2D52] hover:bg-[#163F73] text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors disabled:opacity-60 flex-1 sm:flex-none"
              >
                {isTrackingLocation ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <LogIn className="w-4 h-4" />
                )}
                <span>{isTrackingLocation ? 'Locating...' : 'Check In'}</span>
              </button>
            ) : !isCheckedOut ? (
              <>
                {isBreakControlVisible && (
                  <button
                    type="button"
                    onClick={() => void handleBreakToggle()}
                    disabled={isBreakLoading || isTrackingLocation || maxBreaksReached || shiftSelectionMissing}
                    className={`min-h-[44px] px-3.5 py-2 rounded-[8px] border text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors disabled:opacity-60 ${activeBreakId
                      ? 'bg-[#FFFBEB] border-[#F59E0B] text-[#B45309] hover:bg-[#FEF3C7]'
                      : 'bg-white border-[#CBD5E1] text-[#334155] hover:bg-[#F1F5F9]'
                      }`}
                    title={
                      maxBreaksReached
                        ? `Max breaks (${maxBreaksPerShift}) reached`
                        : activeBreakId
                          ? 'End active break'
                          : 'Start break'
                    }
                  >
                    {isBreakLoading ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Coffee className="w-4 h-4" />
                    )}
                    <span>
                      {isBreakLoading
                        ? 'Updating...'
                        : activeBreakId
                          ? 'End Break'
                          : maxBreaksReached
                            ? `Break Limit (${maxBreaksPerShift})`
                            : totalBreakMinutes > 0
                              ? `Start Break (${totalBreakMinutes}m)`
                              : 'Start Break'}
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void handlePrimaryPunch()}
                  disabled={isTrackingLocation || isBreakLoading || Boolean(activeBreakId) || shiftSelectionMissing}
                  title={activeBreakId ? 'End your active break before checking out' : 'Check out for today'}
                  className="min-h-[44px] px-4 py-2 rounded-[8px] bg-[#B45309] hover:bg-[#92400E] text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors disabled:opacity-60 flex-1 sm:flex-none"
                >
                  {isTrackingLocation ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <LogOut className="w-4 h-4" />
                  )}
                  <span>{isTrackingLocation ? 'Locating...' : 'Check Out'}</span>
                </button>
              </>
            ) : isZeroMinuteAbsent ? (
              <span className="min-h-[38px] px-3.5 py-2 rounded-[8px] bg-[#FEF2F2] border border-[#FECACA] text-[#B91C1C] text-xs font-semibold inline-flex items-center gap-1.5">
                <AlertCircle className="w-4 h-4" />
                <span>Absent (Below Min Hours)</span>
              </span>
            ) : (
              <span className="min-h-[38px] px-3.5 py-2 rounded-[8px] bg-[#ECFDF5] border border-[#A7F3D0] text-[#047857] text-xs font-semibold inline-flex items-center gap-1.5">
                <CheckCircle2 className="w-4 h-4" />
                <span>Shift Completed</span>
              </span>
            )}
          </div>
        </div>

        {visibleError && (
          <div
            role="alert"
            className="rounded-[8px] bg-[#FEF2F2] border border-[#FECACA] px-3 py-2 text-xs text-[#B91C1C] flex items-center justify-between gap-2"
          >
            <span className="flex items-center gap-1.5 font-medium">
              <AlertCircle className="w-4 h-4 shrink-0" />
              {visibleError}
            </span>
            {actionError && (
              <button
                type="button"
                onClick={() => setActionError(null)}
                className="text-[11px] font-semibold underline shrink-0"
              >
                Dismiss
              </button>
            )}
          </div>
        )}

        {actionSuccess && !visibleError && (
          <div
            role="status"
            className="rounded-[8px] bg-[#ECFDF5] border border-[#A7F3D0] px-3 py-2 text-xs text-[#047857] flex items-center justify-between gap-2"
          >
            <span className="flex items-center gap-1.5 font-medium">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              {actionSuccess}
            </span>
            <button
              type="button"
              onClick={() => setActionSuccess(null)}
              className="text-[11px] font-semibold underline shrink-0"
            >
              Dismiss
            </button>
          </div>
        )}

        {locationModal}
      </section>
    );
  }

  // =========================================================================
  // CLEAN ENTERPRISE HERO VARIANT (Employee Dashboard & Attendance Page)
  // =========================================================================
  return (
    <section
      aria-label="Today's Attendance"
      className="bg-[#0F2D52] rounded-[16px] p-5 sm:p-6 text-white shadow-soft-md border border-[#163F73]"
    >
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-5">
        {/* Left: Status, Location, Shift & Timestamps */}
        <div className="space-y-4 flex-1 min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-white/15 text-white border border-white/15">
              <span
                className={`w-2 h-2 rounded-full ${
                  currentStatusTone === 'warning'
                    ? 'bg-amber-300'
                    : currentStatusTone === 'danger'
                      ? 'bg-red-400'
                      : currentStatusTone === 'success'
                        ? 'bg-emerald-300'
                        : 'bg-sky-300'
                }`}
              />
              {currentStatusLabel}
            </span>
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium bg-white/10 text-white/90 border border-white/10">
              <MapPin className="w-3.5 h-3.5 text-amber-300 shrink-0" />
              <span className="truncate max-w-[240px] sm:max-w-xs">{configuredLocationLabel}</span>
            </span>
            {user?.geofenceEnabled && (
              <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium bg-white/10 text-emerald-200 border border-white/10">
                <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                Geofence Active
              </span>
            )}
            {isCheckedIn && !isCheckedOut && activeBreakId && (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-amber-400/20 text-amber-200 border border-amber-300/30">
                <Coffee className="w-3.5 h-3.5 shrink-0" />
                On Break{totalBreakMinutes > 0 ? ` · ${totalBreakMinutes}m` : ''}
              </span>
            )}
            {isCheckedIn && !activeBreakId && totalBreakMinutes > 0 && (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium bg-white/10 text-white/90 border border-white/10">
                <Coffee className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                Break: {totalBreakMinutes}m
              </span>
            )}
          </div>

          <div>
            <h2 className="text-lg sm:text-xl font-bold text-white tracking-tight">
              {!isCheckedIn
                ? 'Ready to record today’s attendance'
                : isZeroMinuteAbsent
                  ? 'Shift marked Absent (Below Min Hours)'
                  : isCheckedOut
                    ? 'Today’s shift is complete'
                    : 'You are currently checked in'}
            </h2>
            <p className="text-xs sm:text-[13px] text-white/80 mt-1">
              Shift: <strong className="text-white">{shiftStartLabel} – {shiftEndLabel}</strong> · Grace cutoff{' '}
              <strong className="text-white">{graceCutoffLabel}</strong>
            </p>
          </div>

          {/* 3 Clean Metrics */}
          <div className="grid grid-cols-3 gap-2.5 sm:gap-3 max-w-xl">
            <div className="bg-white/10 rounded-[10px] px-3 py-2.5 border border-white/10">
              <span className="text-[11px] font-medium text-white/75 block">Check In</span>
              <span className="text-sm sm:text-base font-bold tabular-nums text-white mt-0.5 block">
                {checkInTime || '--:--'}
              </span>
            </div>
            <div className="bg-white/10 rounded-[10px] px-3 py-2.5 border border-white/10">
              <span className="text-[11px] font-medium text-white/75 block">Check Out</span>
              <span className="text-sm sm:text-base font-bold tabular-nums text-white mt-0.5 block">
                {checkOutTime || '--:--'}
              </span>
            </div>
            <div className="bg-white/10 rounded-[10px] px-3 py-2.5 border border-white/10">
              <span className="text-[11px] font-medium text-white/75 block">Duration</span>
              <span className="text-sm sm:text-base font-bold tabular-nums text-amber-200 mt-0.5 block">
                {isCheckedIn ? workingDuration : '0h 0m'}
              </span>
            </div>
          </div>

          {/* Recorded Location Summary (when checked in) */}
          {isCheckedIn && (checkInLocation || checkOutLocation) && (
            <div className="space-y-2 pt-1">
              {checkInLocation && (
                <div className="bg-white/10 rounded-[10px] px-3.5 py-2.5 border border-white/15 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="min-w-0 flex-1">
                    <span className="text-[10px] uppercase tracking-wider font-semibold text-white/70 block">
                      Check-In Location · {checkInLocation.locationType || 'Office'}
                    </span>
                    <span className="text-white font-medium truncate block">
                      {checkInLocation.address}
                    </span>
                    <span className="text-[11px] text-white/70 inline-flex items-center gap-1.5 mt-0.5">
                      <Compass className="w-3 h-3 text-emerald-300" />
                      ±{checkInLocation.accuracy || 12}m · {checkInLocation.source}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      disabled={
                        isTrackingLocation ||
                        isBreakLoading ||
                        shiftSelectionMissing ||
                        (isCheckedIn && Boolean(activeBreakId))
                      }
                      onClick={() => {
                        setLocationModalMode('check-in');
                        setIsLocationModalOpen(true);
                      }}
                      className="min-h-[36px] px-2.5 py-1.5 rounded-[8px] bg-white/15 hover:bg-white/25 text-white font-semibold text-[11px] inline-flex items-center gap-1 border border-white/15 disabled:opacity-60"
                    >
                      <Crosshair className="w-3.5 h-3.5" /> Pin
                    </button>
                    <a
                      href={checkInLocation.mapsUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="min-h-[36px] px-2.5 py-1.5 rounded-[8px] bg-white text-[#0F2D52] font-semibold text-[11px] inline-flex items-center gap-1 hover:bg-[#F1F5F9]"
                    >
                      Map <ExternalLink className="w-3 h-3" />
                    </a>
                  </div>
                </div>
              )}

              {isCheckedOut && checkOutLocation && (
                <div className="bg-white/10 rounded-[10px] px-3.5 py-2.5 border border-white/15 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="min-w-0 flex-1">
                    <span className="text-[10px] uppercase tracking-wider font-semibold text-amber-200 block">
                      Check-Out Location · {checkOutLocation.locationType || 'Office'}
                    </span>
                    <span className="text-white font-medium truncate block">
                      {checkOutLocation.address}
                    </span>
                  </div>
                  <a
                    href={checkOutLocation.mapsUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="min-h-[36px] px-2.5 py-1.5 rounded-[8px] bg-white text-[#0F2D52] font-semibold text-[11px] inline-flex items-center gap-1 hover:bg-[#F1F5F9] shrink-0"
                  >
                    Map <ExternalLink className="w-3 h-3" />
                  </a>
                </div>
              )}
            </div>
          )}

          {applicableShifts.length > 1 && (
            <div className="bg-white/10 rounded-[12px] p-3 border border-white/15 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-amber-200">
                  Assigned Shifts Today — Select a Shift
                </span>
                {!selectedShiftId && (
                  <span className="text-[11px] font-bold text-amber-300">Selection required</span>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                {applicableShifts.map((s) => {
                  const rec = todayShiftRecords.find((r) => r.shiftId === s.shiftId);
                  const isSel = selectedShiftId === s.shiftId;
                  return (
                    <button
                      key={s.shiftId}
                      type="button"
                      onClick={() => {
                        setActionError(null);
                        setSelectedShiftId(s.shiftId);
                      }}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${isSel
                        ? 'bg-white text-[#0F2D52] border-white'
                        : 'bg-white/10 text-white border-white/20 hover:bg-white/20'
                        }`}
                    >
                      {s.name} ({s.startTime}–{s.endTime})
                      {rec?.checkOut ? ' · Completed' : rec?.checkIn ? ' · Checked In' : ''}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {hasNoValidShiftAssignment && (
            <div className="bg-red-500/20 border border-red-300/40 rounded-[10px] p-2.5 text-xs text-red-100">
              No valid shift is currently assigned for today. Contact your Company Admin.
            </div>
          )}

          {todayBreaks.length > 0 && (
            <div className="bg-white/10 rounded-[10px] px-3 py-2 border border-white/15 text-[11px] text-white/90 flex flex-wrap items-center gap-2">
              <span className="font-semibold text-amber-200">Breaks:</span>
              {todayBreaks.map((brk, idx) => (
                <span key={brk.breakId || idx} className="px-2 py-0.5 rounded bg-white/10 font-mono">
                  {brk.breakOutTime}–{brk.breakInTime || 'Active'} ({brk.durationMinutes ?? 0}m)
                </span>
              ))}
              {typeof todayRecord?.deductedBreakMinutes === 'number' && todayRecord.deductedBreakMinutes > 0 && (
                <span className="ml-auto font-semibold text-amber-200">
                  Deducted: {todayRecord.deductedBreakMinutes}m
                </span>
              )}
            </div>
          )}

          {visibleError && (
            <div
              role="alert"
              className="bg-red-500/20 border border-red-300/40 rounded-[10px] p-2.5 text-xs text-red-100 flex items-center justify-between gap-2"
            >
              <div className="flex items-center gap-2">
                <AlertCircle className="w-4 h-4 text-red-200 shrink-0" />
                <span>{visibleError}</span>
              </div>
              {actionError && (
                <button
                  type="button"
                  onClick={() => setActionError(null)}
                  className="text-red-100 hover:text-white text-[11px] font-semibold underline shrink-0"
                >
                  Dismiss
                </button>
              )}
            </div>
          )}

          {actionSuccess && !visibleError && (
            <div
              role="status"
              className="bg-emerald-500/20 border border-emerald-300/40 rounded-[10px] p-2.5 text-xs text-emerald-100 flex items-center justify-between gap-2"
            >
              <div className="flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-200 shrink-0" />
                <span>{actionSuccess}</span>
              </div>
              <button
                type="button"
                onClick={() => setActionSuccess(null)}
                className="text-emerald-100 hover:text-white text-[11px] font-semibold underline shrink-0"
              >
                Dismiss
              </button>
            </div>
          )}
        </div>

        {/* Right: Single Dominant Primary Action + Subtle Secondary Links */}
        <div className="flex flex-col sm:flex-row lg:flex-col items-stretch sm:items-center lg:items-stretch gap-2.5 lg:w-56 shrink-0">
          {!isCheckedIn ? (
            <button
              type="button"
              onClick={() => void handlePrimaryPunch()}
              disabled={isTrackingLocation || shiftSelectionMissing}
              className="min-h-[48px] px-5 py-3 rounded-[10px] bg-white hover:bg-[#F1F5F9] text-[#0F2D52] font-bold text-sm shadow-soft-md transition-colors inline-flex items-center justify-center gap-2 disabled:opacity-70"
            >
              {isTrackingLocation ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <LogIn className="w-4 h-4" />
              )}
              <span>{isTrackingLocation ? 'Locating GPS...' : 'Check In'}</span>
            </button>
          ) : !isCheckedOut ? (
            <>
              {isBreakControlVisible && (
                <button
                  type="button"
                  onClick={() => void handleBreakToggle()}
                  disabled={isBreakLoading || isTrackingLocation || maxBreaksReached || shiftSelectionMissing}
                  title={
                    maxBreaksReached
                      ? `Maximum breaks (${maxBreaksPerShift}) reached for this shift`
                      : activeBreakId
                        ? 'End active break'
                        : 'Start break'
                  }
                  className={`min-h-[44px] px-4 py-2.5 rounded-[10px] font-semibold text-xs sm:text-sm shadow-soft-md transition-colors inline-flex items-center justify-center gap-2 disabled:opacity-60 ${activeBreakId
                    ? 'bg-[#FFFBEB] hover:bg-[#FEF3C7] text-[#B45309] border border-[#F59E0B]'
                    : 'bg-white/15 hover:bg-white/25 text-white border border-white/20'
                    }`}
                >
                  {isBreakLoading ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Coffee className="w-4 h-4" />
                  )}
                  <span>
                    {isBreakLoading
                      ? 'Updating...'
                      : activeBreakId
                        ? 'End Break'
                        : maxBreaksReached
                          ? `Break Limit (${maxBreaksPerShift})`
                          : totalBreakMinutes > 0
                            ? `Start Break (${totalBreakMinutes}m)`
                            : 'Start Break'}
                  </span>
                </button>
              )}
              <button
                type="button"
                onClick={() => void handlePrimaryPunch()}
                disabled={isTrackingLocation || isBreakLoading || Boolean(activeBreakId) || shiftSelectionMissing}
                title={
                  activeBreakId
                    ? 'End your active break before checking out'
                    : 'Check out for today'
                }
                className="min-h-[48px] px-5 py-3 rounded-[10px] bg-amber-400 hover:bg-amber-300 text-[#0F172A] font-bold text-sm shadow-soft-md transition-colors inline-flex items-center justify-center gap-2 disabled:opacity-60"
              >
                {isTrackingLocation ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <LogOut className="w-4 h-4" />
                )}
                <span>{isTrackingLocation ? 'Locating GPS...' : 'Check Out'}</span>
              </button>
            </>
          ) : isZeroMinuteAbsent ? (
            <div className="min-h-[48px] px-4 py-3 rounded-[10px] bg-red-500/20 border border-red-300/40 text-center flex items-center justify-center gap-2 text-sm font-semibold text-red-100">
              <AlertCircle className="w-4 h-4 text-red-300" />
              <span>Absent (Below Min Hours)</span>
            </div>
          ) : (
            <div className="min-h-[48px] px-4 py-3 rounded-[10px] bg-white/15 border border-white/20 text-center flex items-center justify-center gap-2 text-sm font-semibold text-white">
              <CheckCircle2 className="w-4 h-4 text-emerald-300" />
              <span>Shift Completed</span>
            </div>
          )}

          {!isCheckedOut && (
            <button
              type="button"
              onClick={() => {
                setActionError(null);
                setLocationModalMode(!isCheckedIn ? 'check-in' : 'check-out');
                setIsLocationModalOpen(true);
              }}
              disabled={
                isTrackingLocation ||
                isBreakLoading ||
                shiftSelectionMissing ||
                (isCheckedIn && Boolean(activeBreakId))
              }
              title={
                isCheckedIn && activeBreakId
                  ? 'End your active break before checking out'
                  : 'Pinpoint location on map before punching'
              }
              className="min-h-[44px] px-4 py-2 rounded-[10px] bg-white/10 hover:bg-white/20 text-white text-xs font-semibold border border-white/15 inline-flex items-center justify-center gap-1.5 transition-colors disabled:opacity-60"
            >
              <MapPin className="w-3.5 h-3.5 text-amber-300" />
              <span>Mark Location on Map</span>
            </button>
          )}

          {secondaryAction && <div className="flex">{secondaryAction}</div>}
        </div>
      </div>

      {locationModal}
    </section>
  );
};
