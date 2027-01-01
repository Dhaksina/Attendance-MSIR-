import type {
  AttendanceEarlyDeparturePolicy,
  AttendanceGeofencePolicy,
  AttendanceLatePolicy,
  AttendancePolicyVersionConfig,
  AttendanceShiftDefinition,
  AttendanceShiftWorkingHourThresholds,
  CompanyHolidayConfig,
  LocationType,
} from '../types';
import type { AttendancePolicyPublishPayload } from '../services/authApi';

export interface LegacyAttendanceHydrationInput {
  shiftStart?: string;
  shiftEnd?: string;
  gracePeriodMinutes?: number;
  absenceProcessingDelayMinutes?: number;
  attendanceGoLiveDate?: string | null;
  attendanceCycleStartDay?: number;
  timezone?: string;
  geofenceRadiusMeters?: number;
  officeLatitude?: number | null;
  officeLongitude?: number | null;
  officeAddress?: string | null;
  maxGpsAccuracyMeters?: number;
  enforceOfficeGeofence?: boolean;
  allowRestrictedFieldWork?: boolean;
  defaultAllowedLocationModes?: LocationType[];
  autoCheckout?: boolean;
  weeklyOffDays?: number[];
  holidays?: CompanyHolidayConfig[];
}

export interface AttendancePolicyDraft {
  timezone: string;
  effectiveFrom: string;
  changeReason: string;
  confirmRetroactive: boolean;
  attendanceGoLiveDate: string;
  attendanceCycleStartDay: number;
  absenceProcessingDelayMinutes: number;
  autoCheckout: boolean;
  allowMultipleShiftsPerDay: boolean;
  maxShiftsPerEmployeePerDay: number;
  defaultShiftId: string;
  shifts: AttendanceShiftDefinition[];
  dayWorkingHourThresholds: AttendanceShiftWorkingHourThresholds;
  geofencePolicy: AttendanceGeofencePolicy;
  latePolicy: AttendanceLatePolicy;
  earlyDeparturePolicy: AttendanceEarlyDeparturePolicy;
  weeklyOffDays: number[];
  holidays: CompanyHolidayConfig[];
}

export const ALL_LOCATION_MODES: LocationType[] = [
  'Office',
  'Client On-Site',
  'Field Work',
  'Work From Home',
];

function parseHmMinutes(hm: string): number {
  const [h, m] = String(hm || '').split(':').map(Number);
  if (!Number.isInteger(h) || !Number.isInteger(m)) return 0;
  return h * 60 + m;
}

export function createDefaultShiftDefinition(
  overrides: Partial<AttendanceShiftDefinition> = {}
): AttendanceShiftDefinition {
  const startTime = overrides.startTime || '09:00';
  const endTime = overrides.endTime || '17:30';
  const isOvernight =
    typeof overrides.isOvernight === 'boolean'
      ? overrides.isOvernight
      : parseHmMinutes(endTime) < parseHmMinutes(startTime);
  const scheduled = isOvernight
    ? 1440 - parseHmMinutes(startTime) + parseHmMinutes(endTime)
    : Math.max(60, parseHmMinutes(endTime) - parseHmMinutes(startTime));

  return {
    shiftId: overrides.shiftId || 'SHIFT_GENERAL',
    code: overrides.code || 'GEN',
    name: overrides.name || 'General Shift',
    startTime,
    endTime,
    isOvernight,
    maxShiftDurationMinutes: overrides.maxShiftDurationMinutes ?? Math.min(960, Math.max(scheduled + 120, 600)),
    gracePeriodMinutes: overrides.gracePeriodMinutes ?? 10,
    workingHourThresholds: overrides.workingHourThresholds || {
      enabled: false,
      fullDayMinMinutes: Math.min(scheduled, 480),
      halfDayMinMinutes: Math.min(Math.floor(scheduled / 2), 240),
    },
    breakPolicy: overrides.breakPolicy || {
      mode: 'none',
      unpaidBreakMinutes: 0,
      minShiftMinutesForBreak: 0,
      maxBreaksPerShift: null,
      requireLocationOnBreak: false,
    },
    overtimePolicy: overrides.overtimePolicy || {
      enabled: false,
      minOvertimeMinutes: 30,
      roundingMinutes: 15,
      maxDailyOvertimeMinutes: null,
      requiresApproval: true,
    },
    allowedLocationModesOverride: overrides.allowedLocationModesOverride ?? null,
  };
}

export function getCompanyTodayIso(timezone: string): string {
  try {
    return new Date().toLocaleDateString('en-CA', {
      timeZone: timezone || 'Asia/Kolkata',
    });
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

export function hydratePolicyDraftFromVersionOrLegacy(
  activeVersion: AttendancePolicyVersionConfig | null | undefined,
  legacy: LegacyAttendanceHydrationInput
): AttendancePolicyDraft {
  if (activeVersion && Array.isArray(activeVersion.shifts) && activeVersion.shifts.length > 0) {
    const tz = activeVersion.timezone || legacy.timezone || 'Asia/Kolkata';
    return {
      timezone: tz,
      effectiveFrom: getCompanyTodayIso(tz),
      changeReason: '',
      confirmRetroactive: false,
      attendanceGoLiveDate: activeVersion.attendanceGoLiveDate || '',
      attendanceCycleStartDay: activeVersion.attendanceCycleStartDay ?? 1,
      absenceProcessingDelayMinutes: activeVersion.absenceProcessingDelayMinutes ?? 30,
      autoCheckout: activeVersion.autoCheckout ?? true,
      allowMultipleShiftsPerDay: Boolean(activeVersion.allowMultipleShiftsPerDay),
      maxShiftsPerEmployeePerDay: activeVersion.allowMultipleShiftsPerDay
        ? Math.min(3, Math.max(1, activeVersion.maxShiftsPerEmployeePerDay || 2))
        : 1,
      defaultShiftId: activeVersion.defaultShiftId || activeVersion.shifts[0].shiftId,
      shifts: activeVersion.shifts.map((s) => ({
        ...s,
        workingHourThresholds: { ...s.workingHourThresholds },
        breakPolicy: { ...s.breakPolicy },
        overtimePolicy: { ...s.overtimePolicy },
        allowedLocationModesOverride: s.allowedLocationModesOverride
          ? [...s.allowedLocationModesOverride]
          : null,
      })),
      dayWorkingHourThresholds: activeVersion.dayWorkingHourThresholds
        ? { ...activeVersion.dayWorkingHourThresholds }
        : { enabled: false, fullDayMinMinutes: 480, halfDayMinMinutes: 240 },
      geofencePolicy: {
        ...activeVersion.geofencePolicy,
        defaultAllowedLocationModes:
          activeVersion.geofencePolicy?.defaultAllowedLocationModes?.length
            ? [...activeVersion.geofencePolicy.defaultAllowedLocationModes]
            : ['Office'],
      },
      latePolicy: {
        countTowardsReporting: activeVersion.latePolicy?.countTowardsReporting ?? true,
      },
      earlyDeparturePolicy: activeVersion.earlyDeparturePolicy
        ? { ...activeVersion.earlyDeparturePolicy }
        : { enabled: false, mode: 'flag_only', toleranceMinutes: 15 },
      weeklyOffDays: [...(activeVersion.weeklyOffDays ?? legacy.weeklyOffDays ?? [0])],
      holidays: [...(activeVersion.holidays ?? legacy.holidays ?? [])],
    };
  }

  const tz = legacy.timezone || 'Asia/Kolkata';
  const defaultShift = createDefaultShiftDefinition({
    shiftId: 'SHIFT_GENERAL',
    code: 'GEN',
    name: 'General Shift',
    startTime: legacy.shiftStart || '09:00',
    endTime: legacy.shiftEnd || '17:30',
    gracePeriodMinutes: legacy.gracePeriodMinutes ?? 10,
  });

  const hasLegacyCoords =
    typeof legacy.officeLatitude === 'number' &&
    Number.isFinite(legacy.officeLatitude) &&
    typeof legacy.officeLongitude === 'number' &&
    Number.isFinite(legacy.officeLongitude);

  return {
    timezone: tz,
    effectiveFrom: getCompanyTodayIso(tz),
    changeReason: '',
    confirmRetroactive: false,
    attendanceGoLiveDate: legacy.attendanceGoLiveDate || '',
    attendanceCycleStartDay: legacy.attendanceCycleStartDay ?? 1,
    absenceProcessingDelayMinutes: legacy.absenceProcessingDelayMinutes ?? 30,
    autoCheckout: legacy.autoCheckout ?? true,
    allowMultipleShiftsPerDay: false,
    maxShiftsPerEmployeePerDay: 1,
    defaultShiftId: defaultShift.shiftId,
    shifts: [defaultShift],
    dayWorkingHourThresholds: { enabled: false, fullDayMinMinutes: 480, halfDayMinMinutes: 240 },
    geofencePolicy: {
      officeLatitude: hasLegacyCoords ? legacy.officeLatitude! : null,
      officeLongitude: hasLegacyCoords ? legacy.officeLongitude! : null,
      officeAddress: legacy.officeAddress ?? null,
      geofenceRadiusMeters: Math.min(50000, Math.max(50, Math.round(legacy.geofenceRadiusMeters ?? 250))),
      maxGpsAccuracyMeters: Math.min(5000, Math.max(10, Math.round(legacy.maxGpsAccuracyMeters ?? 250))),
      enforceOfficeGeofence:
        typeof legacy.enforceOfficeGeofence === 'boolean'
          ? legacy.enforceOfficeGeofence
          : hasLegacyCoords,
      allowRestrictedFieldWork: legacy.allowRestrictedFieldWork ?? true,
      defaultAllowedLocationModes:
        legacy.defaultAllowedLocationModes?.length
          ? [...legacy.defaultAllowedLocationModes]
          : ['Office'],
    },
    latePolicy: { countTowardsReporting: true },
    earlyDeparturePolicy: { enabled: false, mode: 'flag_only', toleranceMinutes: 15 },
    weeklyOffDays: [...(legacy.weeklyOffDays ?? [0])],
    holidays: [...(legacy.holidays ?? [])],
  };
}

export function buildPublishPayloadFromDraft(
  draft: AttendancePolicyDraft,
  expectedActiveVersionId?: string | null
): AttendancePolicyPublishPayload {
  const companyToday = getCompanyTodayIso(draft.timezone);
  const effDate = draft.effectiveFrom.trim() || companyToday;
  const isRetro = effDate < companyToday;
  return {
    ...(expectedActiveVersionId !== undefined
      ? { expectedActiveVersionId: expectedActiveVersionId ? expectedActiveVersionId : null }
      : {}),
    effectiveFrom: effDate,
    changeReason: draft.changeReason.trim(),
    confirmRetroactive: isRetro ? Boolean(draft.confirmRetroactive) : false,
    timezone: draft.timezone,
    attendanceGoLiveDate: draft.attendanceGoLiveDate.trim() || null,
    attendanceCycleStartDay: Math.round(draft.attendanceCycleStartDay),
    allowMultipleShiftsPerDay: Boolean(draft.allowMultipleShiftsPerDay),
    maxShiftsPerEmployeePerDay: draft.allowMultipleShiftsPerDay
      ? Math.min(3, Math.max(1, Math.round(draft.maxShiftsPerEmployeePerDay)))
      : 1,
    defaultShiftId: draft.defaultShiftId,
    shifts: draft.shifts,
    dayWorkingHourThresholds: draft.dayWorkingHourThresholds,
    weeklyOffDays: [...draft.weeklyOffDays].sort((a, b) => a - b),
    holidays: [...draft.holidays].sort((a, b) => a.date.localeCompare(b.date)),
    absenceProcessingDelayMinutes: Math.round(draft.absenceProcessingDelayMinutes),
    autoCheckout: Boolean(draft.autoCheckout),
    geofencePolicy: draft.geofencePolicy,
    latePolicy: draft.latePolicy,
    earlyDeparturePolicy: draft.earlyDeparturePolicy,
  };
}

export function classifyPolicyVersionStatus(
  version: AttendancePolicyVersionConfig,
  effectiveVersionId: string | null | undefined,
  companyTodayStr: string
): 'Effective' | 'Scheduled' | 'Historical' {
  if (version.effectiveFrom > companyTodayStr) return 'Scheduled';
  if (effectiveVersionId && version.versionId === effectiveVersionId) return 'Effective';
  return 'Historical';
}

export interface PolicyConflictGuidance {
  title: string;
  guidance: string;
  showReloadButton: boolean;
}

export function resolvePolicyPublishConflictGuidance(
  code?: string | null,
  rawMessage?: string | null
): PolicyConflictGuidance {
  const cleanCode = String(code || '').trim();
  const baseMsg = String(rawMessage || '').trim();

  switch (cleanCode) {
    case 'SHIFT_IN_USE_BY_ACTIVE_ASSIGNMENTS':
      return {
        title: 'Shift In Use by Active Assignments',
        guidance: `${baseMsg ? `${baseMsg} ` : ''}Reassign or end active/upcoming employee shift assignments in Employee Management before removing this shift.`,
        showReloadButton: false,
      };
    case 'SHIFT_CHANGE_CONFLICT':
      return {
        title: 'Shift Timing or Cap Conflict',
        guidance: `${baseMsg ? `${baseMsg} ` : ''}Adjust the shift timings or daily shift cap, or update conflicting employee shift assignments in Employee Management first.`,
        showReloadButton: false,
      };
    case 'SHIFT_ASSIGNMENT_CONFLICT':
      return {
        title: 'Concurrent Shift Assignment Update',
        guidance: `${baseMsg ? `${baseMsg} ` : ''}Employee shift assignments changed while publishing. Review assignments or reload the latest policy and retry.`,
        showReloadButton: true,
      };
    default:
      return {
        title: 'Policy Version Conflict (HTTP 409)',
        guidance:
          baseMsg ||
          'Another administrator published a newer attendance policy version. Reload the latest policy before publishing.',
        showReloadButton: true,
      };
  }
}

export function resolveShiftAssignmentErrorMessage(
  code?: string | null,
  rawMessage?: string | null
): string {
  const cleanCode = String(code || '').trim();
  const baseMsg = String(rawMessage || '').trim();
  if (cleanCode === 'TOO_MANY_FUTURE_POLICY_VERSIONS') {
    return `${baseMsg ? `${baseMsg} ` : ''}Specify a narrower Effective To end date or review scheduled future attendance policy versions before retrying.`;
  }
  return baseMsg || 'Failed to save shift assignment.';
}
