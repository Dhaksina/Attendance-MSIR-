import type { VercelRequest, VercelResponse } from '@vercel/node';
import type { Firestore, Transaction } from 'firebase-admin/firestore';
import {
  appendAuditLogInTx,
  getAdminDb,
  getClientIp,
  getCompanyNowParts,
  isValidIanaTimeZone,
  requireVerifiedCaller,
  sendJson,
} from '../_lib/firebaseAdmin.js';
import type {
  AttendanceEarlyDeparturePolicy,
  AttendanceGeofencePolicy,
  AttendanceLatePolicy,
  AttendanceMigrationStateDoc,
  AttendancePolicyDateCounterDoc,
  AttendancePolicyPointerDoc,
  AttendancePolicyVersionConfig,
  AttendanceShiftDefinition,
  CompanyHolidayConfig,
  EmployeeShiftAssignmentDoc,
  LocationType,
} from '../../src/types/index.js';
import {
  MAX_NON_EXPIRED_ASSIGNMENTS_PER_EMPLOYEE,
  validateShiftAssignmentOverlap,
} from './_shiftAssignments.js';

export const MAX_SHIFT_DURATION_MINUTES = 960; // 16 hours hard cap
export const MAX_SHIFTS_PER_EMPLOYEE_PER_DAY = 3;
export const VALID_LOCATION_TYPES = new Set<LocationType>([
  'Office',
  'Client On-Site',
  'Field Work',
  'Work From Home',
]);

const HHMM_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const VALID_HOLIDAY_TYPES = new Set(['National', 'Regional', 'Company']);
const VALID_BREAK_MODES = new Set(['none', 'auto_deduct', 'punch_tracked']);

function stripUndefined<T extends Record<string, any>>(obj: T): T {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as T;
}

export function isValidIsoCalendarDate(val: string): boolean {
  if (!ISO_DATE_REGEX.test(val)) return false;
  const [y, m, d] = val.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function parseHhMmToMinutes(val: string): number | null {
  const m = String(val || '').trim().match(HHMM_REGEX);
  if (!m) return null;
  return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
}

function makeHttpError(message: string, statusCode: number, code?: string): Error {
  const err: any = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

export interface ValidatedAttendancePolicyInput {
  effectiveFrom: string;
  changeReason: string;
  confirmRetroactive: boolean;
  timezone: string;
  attendanceGoLiveDate: string | null;
  attendanceCycleStartDay: number;
  allowMultipleShiftsPerDay: boolean;
  maxShiftsPerEmployeePerDay: number;
  defaultShiftId: string;
  shifts: AttendanceShiftDefinition[];
  dayWorkingHourThresholds: { enabled: boolean; fullDayMinMinutes: number; halfDayMinMinutes: number } | null;
  weeklyOffDays: number[];
  holidays: CompanyHolidayConfig[];
  absenceProcessingDelayMinutes: number;
  autoCheckout: boolean;
  geofencePolicy: AttendanceGeofencePolicy;
  latePolicy: AttendanceLatePolicy;
  earlyDeparturePolicy: AttendanceEarlyDeparturePolicy;
}

export function validateAttendancePolicyInput(
  raw: Record<string, any>,
  options: { companyTodayStr?: string; requireChangeReason?: boolean } = {}
): ValidatedAttendancePolicyInput {
  const timezone = String(raw.timezone || '').trim();
  if (!timezone || !isValidIanaTimeZone(timezone)) {
    throw makeHttpError('Valid IANA timezone is required (e.g., "Asia/Kolkata", "UTC").', 400);
  }

  const companyTodayStr = options.companyTodayStr || getCompanyNowParts(timezone).dateStr;
  const effectiveFrom = String(raw.effectiveFrom || companyTodayStr).trim();
  if (!isValidIsoCalendarDate(effectiveFrom)) {
    throw makeHttpError('effectiveFrom must be a valid YYYY-MM-DD calendar date.', 400);
  }

  const changeReason = String(raw.changeReason || '').trim().slice(0, 300);
  if ((options.requireChangeReason ?? true) && changeReason.length < 5) {
    throw makeHttpError('changeReason is required (minimum 5 characters).', 400);
  }

  const confirmRetroactive = Boolean(raw.confirmRetroactive);
  if (effectiveFrom < companyTodayStr && !confirmRetroactive) {
    throw makeHttpError(
      `Retroactive policy change (effectiveFrom ${effectiveFrom} < ${companyTodayStr}) requires confirmRetroactive: true.`,
      400
    );
  }

  let attendanceGoLiveDate: string | null = null;
  if (raw.attendanceGoLiveDate !== undefined && raw.attendanceGoLiveDate !== null && String(raw.attendanceGoLiveDate).trim() !== '') {
    const goLive = String(raw.attendanceGoLiveDate).trim();
    if (!isValidIsoCalendarDate(goLive)) {
      throw makeHttpError('attendanceGoLiveDate must be a valid YYYY-MM-DD date.', 400);
    }
    attendanceGoLiveDate = goLive;
  }

  const cycleStartDay = raw.attendanceCycleStartDay === undefined ? 1 : Number(raw.attendanceCycleStartDay);
  if (!Number.isInteger(cycleStartDay) || cycleStartDay < 1 || cycleStartDay > 31) {
    throw makeHttpError('attendanceCycleStartDay must be an integer between 1 and 31.', 400);
  }

  const allowMultipleShiftsPerDay = Boolean(raw.allowMultipleShiftsPerDay);
  const maxShiftsRaw =
    raw.maxShiftsPerEmployeePerDay === undefined
      ? allowMultipleShiftsPerDay
        ? MAX_SHIFTS_PER_EMPLOYEE_PER_DAY
        : 1
      : Number(raw.maxShiftsPerEmployeePerDay);
  if (
    !Number.isInteger(maxShiftsRaw) ||
    maxShiftsRaw < 1 ||
    maxShiftsRaw > MAX_SHIFTS_PER_EMPLOYEE_PER_DAY
  ) {
    throw makeHttpError(`maxShiftsPerEmployeePerDay must be an integer between 1 and ${MAX_SHIFTS_PER_EMPLOYEE_PER_DAY}.`, 400);
  }
  if (!allowMultipleShiftsPerDay && maxShiftsRaw !== 1) {
    throw makeHttpError('maxShiftsPerEmployeePerDay must be 1 when allowMultipleShiftsPerDay is false.', 400);
  }

  if (!Array.isArray(raw.shifts) || raw.shifts.length === 0) {
    throw makeHttpError('At least one shift definition is required in shifts[].', 400);
  }

  const seenShiftIds = new Set<string>();
  const seenShiftCodes = new Set<string>();
  const shifts: AttendanceShiftDefinition[] = [];

  for (const s of raw.shifts) {
    const shiftId = String(s?.shiftId || '').trim();
    const code = String(s?.code || shiftId).trim().toUpperCase();
    const name = String(s?.name || code).trim().slice(0, 80);
    if (!shiftId || !/^[A-Za-z0-9_-]{2,40}$/.test(shiftId)) {
      throw makeHttpError(`Invalid shiftId "${shiftId}".`, 400);
    }
    if (seenShiftIds.has(shiftId)) {
      throw makeHttpError(`Duplicate shiftId "${shiftId}".`, 400);
    }
    if (!code || seenShiftCodes.has(code)) {
      throw makeHttpError(`Duplicate or invalid shift code "${code}".`, 400);
    }
    seenShiftIds.add(shiftId);
    seenShiftCodes.add(code);

    const startTime = String(s?.startTime || '').trim();
    const endTime = String(s?.endTime || '').trim();
    const startMin = parseHhMmToMinutes(startTime);
    const endMin = parseHhMmToMinutes(endTime);
    if (startMin === null || endMin === null) {
      throw makeHttpError(`Shift "${shiftId}" requires valid HH:mm startTime and endTime.`, 400);
    }
    const isOvernight = Boolean(s?.isOvernight);
    if (!isOvernight && endMin <= startMin) {
      throw makeHttpError(`Non-overnight shift "${shiftId}" must have endTime later than startTime.`, 400);
    }
    if (isOvernight && endMin >= startMin) {
      throw makeHttpError(`Overnight shift "${shiftId}" must have endTime earlier than startTime (crossing midnight).`, 400);
    }

    const scheduledDuration = isOvernight ? 1440 - startMin + endMin : endMin - startMin;
    const maxShiftDurationMinutes =
      s?.maxShiftDurationMinutes === undefined
        ? Math.min(MAX_SHIFT_DURATION_MINUTES, Math.max(scheduledDuration + 120, 720))
        : Number(s.maxShiftDurationMinutes);
    if (
      !Number.isInteger(maxShiftDurationMinutes) ||
      maxShiftDurationMinutes < scheduledDuration ||
      maxShiftDurationMinutes > MAX_SHIFT_DURATION_MINUTES
    ) {
      throw makeHttpError(
        `Shift "${shiftId}" maxShiftDurationMinutes must be between ${scheduledDuration} and ${MAX_SHIFT_DURATION_MINUTES}.`,
        400
      );
    }

    const gracePeriodMinutes = s?.gracePeriodMinutes === undefined ? 10 : Number(s.gracePeriodMinutes);
    if (!Number.isInteger(gracePeriodMinutes) || gracePeriodMinutes < 0 || gracePeriodMinutes > 180) {
      throw makeHttpError(`Shift "${shiftId}" gracePeriodMinutes must be an integer between 0 and 180.`, 400);
    }

    const wtRaw = s?.workingHourThresholds || {};
    const wtEnabled = Boolean(wtRaw.enabled);
    const fullDayMinMinutes =
      wtRaw.fullDayMinMinutes === undefined ? scheduledDuration : Number(wtRaw.fullDayMinMinutes);
    const halfDayMinMinutes =
      wtRaw.halfDayMinMinutes === undefined ? Math.floor(fullDayMinMinutes / 2) : Number(wtRaw.halfDayMinMinutes);
    if (
      !Number.isFinite(fullDayMinMinutes) ||
      !Number.isFinite(halfDayMinMinutes) ||
      halfDayMinMinutes < 0 ||
      fullDayMinMinutes < 0 ||
      halfDayMinMinutes > fullDayMinMinutes
    ) {
      throw makeHttpError(
        `Shift "${shiftId}" requires valid workingHourThresholds with 0 <= halfDayMinMinutes <= fullDayMinMinutes.`,
        400
      );
    }

    const bpRaw = s?.breakPolicy || {};
    const breakMode = String(bpRaw.mode || 'none').trim() as AttendanceShiftDefinition['breakPolicy']['mode'];
    if (!VALID_BREAK_MODES.has(breakMode)) {
      throw makeHttpError(`Shift "${shiftId}" has invalid breakPolicy.mode "${breakMode}".`, 400);
    }
    const unpaidBreakMinutes = bpRaw.unpaidBreakMinutes === undefined ? 0 : Number(bpRaw.unpaidBreakMinutes);
    const minShiftMinutesForBreak =
      bpRaw.minShiftMinutesForBreak === undefined ? 0 : Number(bpRaw.minShiftMinutesForBreak);
    if (
      !Number.isFinite(unpaidBreakMinutes) ||
      unpaidBreakMinutes < 0 ||
      unpaidBreakMinutes > 240 ||
      !Number.isFinite(minShiftMinutesForBreak) ||
      minShiftMinutesForBreak < 0
    ) {
      throw makeHttpError(`Shift "${shiftId}" has invalid breakPolicy durations.`, 400);
    }
    const maxBreaksPerShift =
      bpRaw.maxBreaksPerShift === undefined || bpRaw.maxBreaksPerShift === null
        ? null
        : Number(bpRaw.maxBreaksPerShift);
    if (maxBreaksPerShift !== null && (!Number.isInteger(maxBreaksPerShift) || maxBreaksPerShift < 1 || maxBreaksPerShift > 10)) {
      throw makeHttpError(`Shift "${shiftId}" maxBreaksPerShift must be null or an integer between 1 and 10.`, 400);
    }

    const otRaw = s?.overtimePolicy || {};
    const otEnabled = Boolean(otRaw.enabled);
    const minOvertimeMinutes = otRaw.minOvertimeMinutes === undefined ? 30 : Number(otRaw.minOvertimeMinutes);
    const roundingMinutes = otRaw.roundingMinutes === undefined ? 15 : Number(otRaw.roundingMinutes);
    const maxDailyOvertimeMinutes =
      otRaw.maxDailyOvertimeMinutes === undefined || otRaw.maxDailyOvertimeMinutes === null
        ? null
        : Number(otRaw.maxDailyOvertimeMinutes);
    if (
      !Number.isFinite(minOvertimeMinutes) ||
      minOvertimeMinutes < 0 ||
      !Number.isFinite(roundingMinutes) ||
      roundingMinutes < 1 ||
      (maxDailyOvertimeMinutes !== null && (!Number.isFinite(maxDailyOvertimeMinutes) || maxDailyOvertimeMinutes < 0))
    ) {
      throw makeHttpError(`Shift "${shiftId}" has invalid overtimePolicy parameters.`, 400);
    }

    let allowedLocationModesOverride: LocationType[] | null = null;
    if (Array.isArray(s?.allowedLocationModesOverride)) {
      const cleanModes: LocationType[] = Array.from(
        new Set<LocationType>(
          (s.allowedLocationModesOverride as unknown[]).map((m) => String(m || '').trim() as LocationType)
        )
      );
      for (const m of cleanModes) {
        if (!VALID_LOCATION_TYPES.has(m)) {
          throw makeHttpError(`Shift "${shiftId}" has invalid location mode "${m}".`, 400);
        }
      }
      allowedLocationModesOverride = cleanModes;
    }

    shifts.push({
      shiftId,
      code,
      name,
      startTime,
      endTime,
      isOvernight,
      maxShiftDurationMinutes,
      gracePeriodMinutes,
      workingHourThresholds: {
        enabled: wtEnabled,
        fullDayMinMinutes: Math.round(fullDayMinMinutes),
        halfDayMinMinutes: Math.round(halfDayMinMinutes),
      },
      breakPolicy: {
        mode: breakMode,
        unpaidBreakMinutes: Math.round(unpaidBreakMinutes),
        minShiftMinutesForBreak: Math.round(minShiftMinutesForBreak),
        maxBreaksPerShift,
        requireLocationOnBreak: Boolean(bpRaw.requireLocationOnBreak),
      },
      overtimePolicy: {
        enabled: otEnabled,
        minOvertimeMinutes: Math.round(minOvertimeMinutes),
        roundingMinutes: Math.round(roundingMinutes),
        maxDailyOvertimeMinutes: maxDailyOvertimeMinutes === null ? null : Math.round(maxDailyOvertimeMinutes),
        requiresApproval: otRaw.requiresApproval === undefined ? true : Boolean(otRaw.requiresApproval),
      },
      ...(allowedLocationModesOverride !== null ? { allowedLocationModesOverride } : {}),
    });
  }

  const defaultShiftId = String(raw.defaultShiftId || '').trim();
  if (!defaultShiftId || !seenShiftIds.has(defaultShiftId)) {
    throw makeHttpError(`defaultShiftId "${defaultShiftId}" must reference one of the defined shifts.`, 400);
  }

  let dayWorkingHourThresholds: ValidatedAttendancePolicyInput['dayWorkingHourThresholds'] = null;
  if (raw.dayWorkingHourThresholds && typeof raw.dayWorkingHourThresholds === 'object') {
    const dt = raw.dayWorkingHourThresholds;
    const fullMin = Number(dt.fullDayMinMinutes ?? 0);
    const halfMin = Number(dt.halfDayMinMinutes ?? 0);
    if (!Number.isFinite(fullMin) || !Number.isFinite(halfMin) || halfMin < 0 || halfMin > fullMin) {
      throw makeHttpError('dayWorkingHourThresholds requires 0 <= halfDayMinMinutes <= fullDayMinMinutes.', 400);
    }
    dayWorkingHourThresholds = {
      enabled: Boolean(dt.enabled),
      fullDayMinMinutes: Math.round(fullMin),
      halfDayMinMinutes: Math.round(halfMin),
    };
  }

  if (!Array.isArray(raw.weeklyOffDays) || raw.weeklyOffDays.length === 0) {
    throw makeHttpError('weeklyOffDays must be an explicit non-empty array of weekday numbers (0..6).', 400);
  }
  const weeklyOffDays = Array.from(
    new Set(
      raw.weeklyOffDays.map((n: any) => {
        const num = Number(n);
        if (!Number.isInteger(num) || num < 0 || num > 6) {
          throw makeHttpError(`Invalid weeklyOffDays entry "${String(n)}". Expected 0..6.`, 400);
        }
        return num;
      })
    )
  ).sort((a, b) => a - b);

  // New tenants default to empty holidays: [] — never inject platform/MSIR holidays
  const holidays: CompanyHolidayConfig[] = [];
  if (raw.holidays !== undefined) {
    if (!Array.isArray(raw.holidays)) {
      throw makeHttpError('holidays must be an array.', 400);
    }
    const seenDates = new Set<string>();
    for (const h of raw.holidays) {
      const date = String(h?.date || '').trim();
      const name = String(h?.name || '').trim().slice(0, 120);
      const type = String(h?.type || 'Company').trim() as CompanyHolidayConfig['type'];
      if (!isValidIsoCalendarDate(date) || !name || !VALID_HOLIDAY_TYPES.has(type)) {
        throw makeHttpError(`Invalid holiday entry "${date || 'unknown'}".`, 400);
      }
      if (!seenDates.has(date)) {
        seenDates.add(date);
        holidays.push({ date, name, type });
      }
    }
    holidays.sort((a, b) => a.date.localeCompare(b.date));
  }

  const absenceProcessingDelayMinutes =
    raw.absenceProcessingDelayMinutes === undefined ? 30 : Number(raw.absenceProcessingDelayMinutes);
  if (
    !Number.isInteger(absenceProcessingDelayMinutes) ||
    absenceProcessingDelayMinutes < 0 ||
    absenceProcessingDelayMinutes > 240
  ) {
    throw makeHttpError('absenceProcessingDelayMinutes must be an integer between 0 and 240.', 400);
  }

  const gpRaw = (raw.geofencePolicy && typeof raw.geofencePolicy === 'object' ? raw.geofencePolicy : {}) as Record<string, any>;
  const enforceOfficeGeofence = gpRaw.enforceOfficeGeofence === undefined ? true : Boolean(gpRaw.enforceOfficeGeofence);
  const geofenceRadiusMeters = Number(gpRaw.geofenceRadiusMeters ?? 200);
  const maxGpsAccuracyMeters = Number(gpRaw.maxGpsAccuracyMeters ?? 500);
  if (!Number.isFinite(geofenceRadiusMeters) || geofenceRadiusMeters < 50 || geofenceRadiusMeters > 50000) {
    throw makeHttpError('geofencePolicy.geofenceRadiusMeters must be between 50 and 50,000.', 400);
  }
  if (!Number.isFinite(maxGpsAccuracyMeters) || maxGpsAccuracyMeters < 10 || maxGpsAccuracyMeters > 5000) {
    throw makeHttpError('geofencePolicy.maxGpsAccuracyMeters must be between 10 and 5,000.', 400);
  }

  let officeLatitude: number | null = null;
  let officeLongitude: number | null = null;
  if (gpRaw.officeLatitude !== undefined && gpRaw.officeLatitude !== null) {
    const lat = Number(gpRaw.officeLatitude);
    const lng = Number(gpRaw.officeLongitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180 || (lat === 0 && lng === 0)) {
      throw makeHttpError('Invalid geofencePolicy officeLatitude / officeLongitude coordinates.', 400);
    }
    officeLatitude = lat;
    officeLongitude = lng;
  } else if (enforceOfficeGeofence) {
    throw makeHttpError('geofencePolicy.officeLatitude and officeLongitude are required when enforceOfficeGeofence is enabled.', 400);
  }

  const defaultAllowedLocationModes: LocationType[] = Array.isArray(gpRaw.defaultAllowedLocationModes)
    ? Array.from(new Set(gpRaw.defaultAllowedLocationModes.map((m: any) => String(m || '').trim() as LocationType)))
    : ['Office'];
  if (defaultAllowedLocationModes.length === 0) {
    throw makeHttpError('geofencePolicy.defaultAllowedLocationModes cannot be empty.', 400);
  }
  for (const m of defaultAllowedLocationModes) {
    if (!VALID_LOCATION_TYPES.has(m)) {
      throw makeHttpError(`Invalid defaultAllowedLocationModes entry "${m}".`, 400);
    }
  }

  const earlyRaw = (raw.earlyDeparturePolicy && typeof raw.earlyDeparturePolicy === 'object' ? raw.earlyDeparturePolicy : {}) as Record<string, any>;
  const earlyMode = String(earlyRaw.mode || 'flag_only').trim() as AttendanceEarlyDeparturePolicy['mode'];
  if (earlyMode !== 'flag_only' && earlyMode !== 'half_day') {
    throw makeHttpError(`Invalid earlyDeparturePolicy.mode "${earlyMode}".`, 400);
  }
  const toleranceMinutes = earlyRaw.toleranceMinutes === undefined ? 0 : Number(earlyRaw.toleranceMinutes);
  if (!Number.isInteger(toleranceMinutes) || toleranceMinutes < 0 || toleranceMinutes > 180) {
    throw makeHttpError('earlyDeparturePolicy.toleranceMinutes must be an integer between 0 and 180.', 400);
  }

  return {
    effectiveFrom,
    changeReason,
    confirmRetroactive,
    timezone,
    attendanceGoLiveDate,
    attendanceCycleStartDay: cycleStartDay,
    allowMultipleShiftsPerDay,
    maxShiftsPerEmployeePerDay: maxShiftsRaw,
    defaultShiftId,
    shifts,
    dayWorkingHourThresholds,
    weeklyOffDays,
    holidays,
    absenceProcessingDelayMinutes,
    autoCheckout: Boolean(raw.autoCheckout),
    geofencePolicy: stripUndefined({
      officeLatitude,
      officeLongitude,
      officeAddress: gpRaw.officeAddress ? String(gpRaw.officeAddress).trim().slice(0, 240) : null,
      geofenceRadiusMeters: Math.round(geofenceRadiusMeters),
      maxGpsAccuracyMeters: Math.round(maxGpsAccuracyMeters),
      enforceOfficeGeofence,
      allowRestrictedFieldWork: Boolean(gpRaw.allowRestrictedFieldWork),
      defaultAllowedLocationModes,
    }),
    latePolicy: {
      countTowardsReporting: raw.latePolicy?.countTowardsReporting === undefined ? true : Boolean(raw.latePolicy.countTowardsReporting),
    },
    earlyDeparturePolicy: {
      enabled: Boolean(earlyRaw.enabled),
      mode: earlyMode,
      toleranceMinutes,
    },
  };
}

/**
 * Resolves server-authorized location modes and Office geofence enforcement independently.
 * Field-work authorization never disables Office geofence enforcement when locationType === 'Office'.
 */
export function resolveAuthorizedLocationPolicy(params: {
  policy: Pick<AttendancePolicyVersionConfig, 'geofencePolicy'>;
  shift?: Pick<AttendanceShiftDefinition, 'allowedLocationModesOverride'> | null;
  empData: Record<string, any>;
}): {
  allowedLocationModes: Set<LocationType>;
  officeGeofenceEnforced: boolean;
} {
  const { policy, shift, empData } = params;
  const baseModes = new Set<LocationType>(
    Array.isArray(policy.geofencePolicy?.defaultAllowedLocationModes) &&
    policy.geofencePolicy.defaultAllowedLocationModes.length > 0
      ? policy.geofencePolicy.defaultAllowedLocationModes
      : ['Office']
  );

  let employeeModes: Set<LocationType>;
  if (Array.isArray(empData?.allowedLocationModes) && empData.allowedLocationModes.length > 0) {
    employeeModes = new Set<LocationType>(
      empData.allowedLocationModes.filter((m: any) => VALID_LOCATION_TYPES.has(m))
    );
  } else {
    employeeModes = new Set<LocationType>(baseModes);
    if (empData?.fieldWorkAuthorized === true || policy.geofencePolicy?.allowRestrictedFieldWork === true) {
      employeeModes.add('Client On-Site');
      employeeModes.add('Field Work');
      employeeModes.add('Work From Home');
    }
  }

  if (Array.isArray(shift?.allowedLocationModesOverride) && shift.allowedLocationModesOverride.length > 0) {
    const shiftSet = new Set<LocationType>(shift.allowedLocationModesOverride);
    for (const m of Array.from(employeeModes)) {
      if (!shiftSet.has(m)) {
        employeeModes.delete(m);
      }
    }
  }

  const officeGeofenceEnforced =
    policy.geofencePolicy?.enforceOfficeGeofence !== false && empData?.geofenceEnabled !== false;

  return {
    allowedLocationModes: employeeModes,
    officeGeofenceEnforced,
  };
}

const SHIFT_ASSIGNMENTS_GUARD_PAGE_SIZE = 500;

/**
 * Validates that publishing a policy version does not remove or break any active/upcoming
 * employee shift assignments (`effectiveToSortKey >= input.effectiveFrom`).
 *
 * Production prerequisites before deploying PRH-1:
 * 1. `runEffectiveToSortKeyBackfill` must be completed and verified for all existing tenants
 *    so legacy `shift_assignments` documents include `effectiveToSortKey`.
 * 2. The `shift_assignments` COLLECTION_GROUP composite index (`companyId ASC`,
 *    `effectiveToSortKey ASC`) in `firestore.indexes.json` must be deployed.
 */
async function validateActiveShiftAssignmentsForPolicy(
  db: Firestore,
  companyId: string,
  input: ValidatedAttendancePolicyInput
): Promise<void> {
  const newShiftsById = new Map(input.shifts.map((s) => [s.shiftId, s]));
  const maxShiftsPerDay = input.allowMultipleShiftsPerDay
    ? Math.min(MAX_SHIFTS_PER_EMPLOYEE_PER_DAY, input.maxShiftsPerEmployeePerDay || 1)
    : 1;

  const byEmployee = new Map<string, EmployeeShiftAssignmentDoc[]>();
  const removedRefs = new Map<string, number>();
  let cursor: FirebaseFirestore.QueryDocumentSnapshot | null = null;

  while (true) {
    let q = db
      .collectionGroup('shift_assignments')
      .where('companyId', '==', companyId)
      .where('effectiveToSortKey', '>=', input.effectiveFrom)
      .orderBy('effectiveToSortKey', 'asc')
      .limit(SHIFT_ASSIGNMENTS_GUARD_PAGE_SIZE);
    if (cursor) {
      q = q.startAfter(cursor);
    }
    const snap = await q.get();
    if (snap.empty) break;

    for (const docSnap of snap.docs) {
      const a = docSnap.data() as EmployeeShiftAssignmentDoc;
      if (!newShiftsById.has(a.shiftId)) {
        removedRefs.set(a.shiftId, (removedRefs.get(a.shiftId) || 0) + 1);
      }
      const empKey = String(a.employeeId || '').trim().toUpperCase();
      if (empKey) {
        const list = byEmployee.get(empKey) || [];
        list.push(a);
        byEmployee.set(empKey, list);
      }
    }

    if (snap.docs.length < SHIFT_ASSIGNMENTS_GUARD_PAGE_SIZE) break;
    cursor = snap.docs[snap.docs.length - 1];
  }

  if (removedRefs.size > 0) {
    const summary = Array.from(removedRefs.entries())
      .map(([sid, count]) => `${sid} (${count})`)
      .join(', ');
    throw makeHttpError(
      `Cannot remove shift(s) [${summary}] referenced by active or upcoming employee shift assignments on or after ${input.effectiveFrom}.`,
      409,
      'SHIFT_IN_USE_BY_ACTIVE_ASSIGNMENTS'
    );
  }

  for (const [empId, assignments] of byEmployee.entries()) {
    const sorted = [...assignments].sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
    for (let i = 0; i < sorted.length; i += 1) {
      const candidate = sorted[i];
      const prior = sorted.slice(0, i);
      try {
        validateShiftAssignmentOverlap({
          candidate: {
            shiftId: candidate.shiftId,
            effectiveFrom: candidate.effectiveFrom,
            effectiveTo: candidate.effectiveTo ?? null,
          },
          existingAssignments: prior,
          shiftsById: newShiftsById,
          timeZone: input.timezone,
          maxShiftsPerDay,
        });
      } catch (err: any) {
        throw makeHttpError(
          `Cannot publish policy effective ${input.effectiveFrom}: shift definition conflicts with active assignments for employee ${empId} (${err?.message || 'schedule conflict'}).`,
          409,
          'SHIFT_CHANGE_CONFLICT'
        );
      }
    }
  }
}

export async function publishAttendancePolicyVersion(
  db: Firestore,
  params: {
    companyId: string;
    actorEmployeeId: string;
    actorRole: string;
    ipAddress?: string;
    input: ValidatedAttendancePolicyInput;
    expectedActiveVersionId?: string | null;
  }
): Promise<{
  pointer: AttendancePolicyPointerDoc;
  version: AttendancePolicyVersionConfig;
  counter: AttendancePolicyDateCounterDoc;
}> {
  const { companyId, actorEmployeeId, actorRole, ipAddress, input, expectedActiveVersionId } = params;
  const pointerRef = db.doc(`companies/${companyId}/settings/attendance_policy`);
  const counterRef = db.doc(`companies/${companyId}/settings/attendance_policy/counters/${input.effectiveFrom}`);
  const metaRef = db.doc(`companies/${companyId}/settings/shift_assignments_meta`);
  const nowIso = new Date().toISOString();
  const companyTodayStr = getCompanyNowParts(input.timezone).dateStr;
  const isRetroactive = input.effectiveFrom < companyTodayStr;

  const preMetaSnap = await metaRef.get();
  const preMetaRev = preMetaSnap.exists && typeof preMetaSnap.data()?.revision === 'number'
    ? Number(preMetaSnap.data()!.revision)
    : 0;
  await validateActiveShiftAssignmentsForPolicy(db, companyId, input);

  return db.runTransaction(
    async (tx: Transaction) => {
      const [pointerSnap, counterSnap, metaSnap] = await Promise.all([
        tx.get(pointerRef),
        tx.get(counterRef),
        tx.get(metaRef),
      ]);
      const currentMetaRev = metaSnap.exists && typeof metaSnap.data()?.revision === 'number'
        ? Number(metaSnap.data()!.revision)
        : 0;
      if (currentMetaRev !== preMetaRev) {
        throw makeHttpError(
          'Employee shift assignments changed during policy validation; please retry publishing.',
          409,
          'SHIFT_ASSIGNMENT_CONFLICT'
        );
      }
      const currentPointer = pointerSnap.exists ? (pointerSnap.data() as AttendancePolicyPointerDoc) : null;

      if (expectedActiveVersionId !== undefined) {
        const expected =
          expectedActiveVersionId === null ? '' : String(expectedActiveVersionId).trim();
        const actual = currentPointer?.activeVersionId || '';
        if (actual !== expected) {
          throw makeHttpError(
            `Optimistic concurrency conflict: expected activeVersionId "${expected || 'none'}", found "${actual || 'none'}".`,
            409,
            'POLICY_VERSION_CONFLICT'
          );
        }
      }

      const prevSeq = counterSnap.exists ? Number(counterSnap.data()?.lastSeq || 0) : 0;
      const nextSeq = prevSeq + 1;
      const versionId = `APV_${input.effectiveFrom}_${String(nextSeq).padStart(3, '0')}`;
      const versionRef = db.doc(`companies/${companyId}/settings/attendance_policy/versions/${versionId}`);
      const existingVerSnap = await tx.get(versionRef);
      if (existingVerSnap.exists) {
        throw makeHttpError(
          `Policy version "${versionId}" already exists; cannot overwrite immutable version.`,
          409,
          'VERSION_ALREADY_EXISTS'
        );
      }

      const counterDoc: AttendancePolicyDateCounterDoc = {
        effectiveFrom: input.effectiveFrom,
        lastSeq: nextSeq,
        updatedAt: nowIso,
        updatedBy: actorEmployeeId,
      };

      const versionDoc: AttendancePolicyVersionConfig = stripUndefined({
        companyId,
        versionId,
        sequenceNumber: nextSeq,
        effectiveFrom: input.effectiveFrom,
        changeReason: input.changeReason,
        timezone: input.timezone,
        attendanceGoLiveDate: input.attendanceGoLiveDate,
        attendanceCycleStartDay: input.attendanceCycleStartDay,
        allowMultipleShiftsPerDay: input.allowMultipleShiftsPerDay,
        maxShiftsPerEmployeePerDay: input.maxShiftsPerEmployeePerDay,
        defaultShiftId: input.defaultShiftId,
        shifts: input.shifts,
        ...(input.dayWorkingHourThresholds ? { dayWorkingHourThresholds: input.dayWorkingHourThresholds } : {}),
        weeklyOffDays: input.weeklyOffDays,
        holidays: input.holidays,
        absenceProcessingDelayMinutes: input.absenceProcessingDelayMinutes,
        autoCheckout: input.autoCheckout,
        geofencePolicy: input.geofencePolicy,
        latePolicy: input.latePolicy,
        earlyDeparturePolicy: input.earlyDeparturePolicy,
        isRetroactive,
        retroactiveConfirmed: isRetroactive ? input.confirmRetroactive : false,
        createdAt: nowIso,
        createdBy: actorEmployeeId,
      });

      const pointerDoc: AttendancePolicyPointerDoc = {
        companyId,
        activeVersionId: versionId,
        effectiveFrom: input.effectiveFrom,
        updatedAt: nowIso,
        updatedBy: actorEmployeeId,
      };

      tx.set(counterRef, counterDoc);
      tx.create(versionRef, versionDoc);
      tx.set(pointerRef, pointerDoc);

      appendAuditLogInTx(tx, db, {
        companyId,
        actorEmployeeId,
        actorRole,
        action: isRetroactive ? 'RETROACTIVE_ATTENDANCE_POLICY_VERSION_PUBLISHED' : 'ATTENDANCE_POLICY_VERSION_PUBLISHED',
        targetType: 'settings',
        targetId: `attendance_policy:${versionId}`,
        ipAddress,
        before: currentPointer ? { activeVersionId: currentPointer.activeVersionId, effectiveFrom: currentPointer.effectiveFrom } : null,
        after: { activeVersionId: versionId, effectiveFrom: input.effectiveFrom, sequenceNumber: nextSeq, changeReason: input.changeReason },
      });

      return { pointer: pointerDoc, version: versionDoc, counter: counterDoc };
    },
    { maxAttempts: 5 }
  );
}

export async function loadEffectiveAttendancePolicyVersionInTx(
  tx: Transaction,
  db: Firestore,
  companyId: string,
  shiftDate: string
): Promise<AttendancePolicyVersionConfig | null> {
  const q = db
    .collection(`companies/${companyId}/settings/attendance_policy/versions`)
    .where('effectiveFrom', '<=', shiftDate)
    .orderBy('effectiveFrom', 'desc')
    .orderBy('sequenceNumber', 'desc')
    .orderBy('createdAt', 'desc')
    .limit(1);
  const snap = await tx.get(q);
  if (snap.empty) return null;
  return snap.docs[0].data() as AttendancePolicyVersionConfig;
}

export async function loadEffectiveAttendancePolicyVersion(
  db: Firestore,
  companyId: string,
  shiftDate: string
): Promise<AttendancePolicyVersionConfig | null> {
  const snap = await db
    .collection(`companies/${companyId}/settings/attendance_policy/versions`)
    .where('effectiveFrom', '<=', shiftDate)
    .orderBy('effectiveFrom', 'desc')
    .orderBy('sequenceNumber', 'desc')
    .orderBy('createdAt', 'desc')
    .limit(1)
    .get();
  if (snap.empty) return null;
  return snap.docs[0].data() as AttendancePolicyVersionConfig;
}

export function validateEffectivePolicyTimezone(
  policyVersion: AttendancePolicyVersionConfig | null | undefined,
  legacySettings?: Record<string, any> | null
): string {
  if (policyVersion) {
    const tz = String(policyVersion.timezone || '').trim();
    if (!tz || !isValidIanaTimeZone(tz)) {
      const err: any = new Error(
        `Invalid or missing timezone (${tz || 'empty'}) in tenant attendance policy.`
      );
      err.statusCode = 400;
      throw err;
    }
    return tz;
  }
  const legacyTz =
    typeof legacySettings?.timezone === 'string' ? legacySettings.timezone.trim() : '';
  if (legacyTz) {
    if (!isValidIanaTimeZone(legacyTz)) {
      const err: any = new Error(`Invalid timezone (${legacyTz}) in tenant attendance settings.`);
      err.statusCode = 400;
      throw err;
    }
    return legacyTz;
  }
  return 'Asia/Kolkata';
}

export async function resolveTenantAuthoritativeTimezone(
  db: Firestore,
  companyId: string,
  nowMs?: number
): Promise<string> {
  const refNowMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  // Maximum IANA UTC offset is +14:00 (Pacific/Kiritimati). Query up to UTC+14 date so
  // no already-effective version is missed, while excluding clearly future-dated versions.
  const maxOffsetDate = new Date(refNowMs + 14 * 60 * 60 * 1000);
  const maxCandidateDateStr = `${maxOffsetDate.getUTCFullYear()}-${String(
    maxOffsetDate.getUTCMonth() + 1
  ).padStart(2, '0')}-${String(maxOffsetDate.getUTCDate()).padStart(2, '0')}`;

  const settingsRef = db.doc(`companies/${companyId}/settings/attendance`);
  const candidatesQuery = db
    .collection(`companies/${companyId}/settings/attendance_policy/versions`)
    .where('effectiveFrom', '<=', maxCandidateDateStr)
    .orderBy('effectiveFrom', 'desc')
    .orderBy('sequenceNumber', 'desc')
    .orderBy('createdAt', 'desc')
    .limit(20);

  const [settingsSnap, candidatesSnap] = await Promise.all([
    settingsRef.get(),
    candidatesQuery.get(),
  ]);
  const legacySettings = settingsSnap.exists ? settingsSnap.data() || {} : null;

  for (const docSnap of candidatesSnap.docs) {
    const candidate = docSnap.data() as AttendancePolicyVersionConfig;
    const candidateTz = validateEffectivePolicyTimezone(candidate, legacySettings);
    const dateInCandidateTz = getCompanyNowParts(candidateTz, refNowMs).dateStr;
    if (candidate.effectiveFrom && candidate.effectiveFrom <= dateInCandidateTz) {
      return candidateTz;
    }
  }

  // If no candidate <= maxCandidateDateStr is effective yet, check if future-only v2.1 versions exist
  if (candidatesSnap.empty) {
    const anyVersionSnap = await db
      .collection(`companies/${companyId}/settings/attendance_policy/versions`)
      .limit(1)
      .get();
    if (!anyVersionSnap.empty && !legacySettings?.timezone) {
      const err: any = new Error(
        'No effective attendance policy version or valid legacy timezone is configured for the current date.'
      );
      err.statusCode = 400;
      throw err;
    }
  }

  return validateEffectivePolicyTimezone(null, legacySettings);
}

export async function migrateMsirAttendancePolicy(
  db: Firestore,
  params: {
    actorEmployeeId: string;
    actorRole: string;
    ipAddress?: string;
    companyId?: string;
  }
): Promise<{
  migrated: boolean;
  skipped: boolean;
  versionId: string;
  migrationState: AttendanceMigrationStateDoc;
}> {
  const companyId = String(params.companyId || 'MSIR').trim();
  if (companyId !== 'MSIR') {
    throw makeHttpError('MSIR migration can only target companyId "MSIR".', 400);
  }

  const legacyRef = db.doc(`companies/MSIR/settings/attendance`);
  const pointerRef = db.doc(`companies/MSIR/settings/attendance_policy`);
  const migrationRef = db.doc(`companies/MSIR/attendance_migrations/state`);
  const nowIso = new Date().toISOString();

  return db.runTransaction(async (tx) => {
    const [legacySnap, pointerSnap, migrationSnap] = await Promise.all([
      tx.get(legacyRef),
      tx.get(pointerRef),
      tx.get(migrationRef),
    ]);

    const existingMigration = migrationSnap.exists ? (migrationSnap.data() as AttendanceMigrationStateDoc) : null;
    if (existingMigration?.msirMigrated && existingMigration?.msirSeededVersionId) {
      return {
        migrated: false,
        skipped: true,
        versionId: existingMigration.msirSeededVersionId,
        migrationState: existingMigration,
      };
    }

    // Re-migration after rollback: reuse existing immutable seeded version if present
    if (existingMigration?.status === 'RolledBack' && existingMigration?.msirSeededVersionId) {
      const seededId = existingMigration.msirSeededVersionId;
      const seededRef = db.doc(`companies/MSIR/settings/attendance_policy/versions/${seededId}`);
      const seededSnap = await tx.get(seededRef);
      if (seededSnap.exists) {
        const seededData = seededSnap.data() as AttendancePolicyVersionConfig;
        const prevPointer = pointerSnap.exists ? (pointerSnap.data() as AttendancePolicyPointerDoc) : null;
        const restoredPointer: AttendancePolicyPointerDoc = {
          companyId: 'MSIR',
          activeVersionId: seededId,
          effectiveFrom: seededData.effectiveFrom,
          updatedAt: nowIso,
          updatedBy: params.actorEmployeeId,
        };
        const nextMigrationState: AttendanceMigrationStateDoc = {
          ...existingMigration,
          status: 'Completed',
          msirMigrated: true,
          msirPreviousPointer: prevPointer,
          verifiedAt: nowIso,
          updatedAt: nowIso,
          updatedBy: params.actorEmployeeId,
        };
        tx.set(pointerRef, restoredPointer);
        tx.set(migrationRef, nextMigrationState);
        appendAuditLogInTx(tx, db, {
          companyId: 'MSIR',
          actorEmployeeId: params.actorEmployeeId,
          actorRole: params.actorRole,
          action: 'MSIR_ATTENDANCE_POLICY_REMIGRATED',
          targetType: 'settings',
          targetId: `attendance_policy:${seededId}`,
          ipAddress: params.ipAddress,
          before: prevPointer,
          after: restoredPointer,
        });
        return {
          migrated: true,
          skipped: false,
          versionId: seededId,
          migrationState: nextMigrationState,
        };
      }
    }

    if (!legacySnap.exists) {
      throw makeHttpError('Legacy companies/MSIR/settings/attendance document not found for migration.', 404);
    }

    const legacy = legacySnap.data() || {};
    const effectiveFrom =
      typeof legacy.attendanceGoLiveDate === 'string' && isValidIsoCalendarDate(legacy.attendanceGoLiveDate)
        ? legacy.attendanceGoLiveDate
        : '2026-01-01';
    const shiftStart = typeof legacy.shiftStart === 'string' && parseHhMmToMinutes(legacy.shiftStart) !== null ? legacy.shiftStart : '09:00';
    const shiftEnd = typeof legacy.shiftEnd === 'string' && parseHhMmToMinutes(legacy.shiftEnd) !== null ? legacy.shiftEnd : '17:30';
    const startMin = parseHhMmToMinutes(shiftStart) ?? 540;
    const endMin = parseHhMmToMinutes(shiftEnd) ?? 1050;
    const scheduledDuration = endMin > startMin ? endMin - startMin : 510;

    const counterRef = db.doc(`companies/MSIR/settings/attendance_policy/counters/${effectiveFrom}`);
    const counterSnap = await tx.get(counterRef);
    const prevSeq = counterSnap.exists ? Number(counterSnap.data()?.lastSeq || 0) : 0;
    const nextSeq = prevSeq + 1;
    const versionId = `APV_${effectiveFrom}_${String(nextSeq).padStart(3, '0')}`;
    const versionRef = db.doc(`companies/MSIR/settings/attendance_policy/versions/${versionId}`);
    const versionSnap = await tx.get(versionRef);

    if (versionSnap.exists) {
      throw makeHttpError(`MSIR seed version "${versionId}" already exists; cannot overwrite.`, 409);
    }

    const holidays: CompanyHolidayConfig[] = Array.isArray(legacy.holidays) ? legacy.holidays : [];
    const weeklyOffDays: number[] =
      Array.isArray(legacy.weeklyOffDays) && legacy.weeklyOffDays.length > 0 ? legacy.weeklyOffDays : [0, 6];
    const timezone =
      typeof legacy.timezone === 'string' && isValidIanaTimeZone(legacy.timezone) ? legacy.timezone : 'Asia/Kolkata';

    const versionDoc: AttendancePolicyVersionConfig = stripUndefined({
      companyId: 'MSIR',
      versionId,
      sequenceNumber: nextSeq,
      effectiveFrom,
      changeReason: 'Initial MSIR tenant migration to v2.1 Attendance Policy Engine',
      timezone,
      attendanceGoLiveDate: legacy.attendanceGoLiveDate ?? effectiveFrom,
      attendanceCycleStartDay: typeof legacy.attendanceCycleStartDay === 'number' ? legacy.attendanceCycleStartDay : 1,
      allowMultipleShiftsPerDay: false,
      maxShiftsPerEmployeePerDay: 1,
      defaultShiftId: 'GEN',
      shifts: [
        {
          shiftId: 'GEN',
          code: 'GEN',
          name: 'General Shift',
          startTime: shiftStart,
          endTime: shiftEnd,
          isOvernight: false,
          maxShiftDurationMinutes: Math.min(MAX_SHIFT_DURATION_MINUTES, Math.max(scheduledDuration + 120, 720)),
          gracePeriodMinutes: typeof legacy.gracePeriodMinutes === 'number' ? legacy.gracePeriodMinutes : 10,
          workingHourThresholds: {
            enabled: false,
            fullDayMinMinutes: scheduledDuration,
            halfDayMinMinutes: Math.floor(scheduledDuration / 2),
          },
          breakPolicy: {
            mode: 'none',
            unpaidBreakMinutes: 0,
            minShiftMinutesForBreak: 0,
            maxBreaksPerShift: null,
            requireLocationOnBreak: false,
          },
          overtimePolicy: {
            enabled: false,
            minOvertimeMinutes: 30,
            roundingMinutes: 15,
            maxDailyOvertimeMinutes: null,
            requiresApproval: true,
          },
        },
      ],
      weeklyOffDays,
      holidays,
      absenceProcessingDelayMinutes:
        typeof legacy.absenceProcessingDelayMinutes === 'number' ? legacy.absenceProcessingDelayMinutes : 30,
      autoCheckout: Boolean(legacy.autoCheckout),
      geofencePolicy: {
        officeLatitude: typeof legacy.officeLatitude === 'number' ? legacy.officeLatitude : null,
        officeLongitude: typeof legacy.officeLongitude === 'number' ? legacy.officeLongitude : null,
        officeAddress: typeof legacy.officeAddress === 'string' ? legacy.officeAddress : null,
        geofenceRadiusMeters: typeof legacy.geofenceRadiusMeters === 'number' ? legacy.geofenceRadiusMeters : 2000,
        maxGpsAccuracyMeters: typeof legacy.maxGpsAccuracyMeters === 'number' ? legacy.maxGpsAccuracyMeters : 2000,
        enforceOfficeGeofence: typeof legacy.officeLatitude === 'number' && typeof legacy.officeLongitude === 'number',
        allowRestrictedFieldWork: Boolean(legacy.allowRestrictedFieldWork),
        defaultAllowedLocationModes: ['Office'],
      },
      latePolicy: {
        countTowardsReporting: true,
      },
      earlyDeparturePolicy: {
        enabled: false,
        mode: 'flag_only',
        toleranceMinutes: 0,
      },
      isRetroactive: false,
      retroactiveConfirmed: false,
      createdAt: nowIso,
      createdBy: params.actorEmployeeId,
    });

    const prevPointer = pointerSnap.exists ? (pointerSnap.data() as AttendancePolicyPointerDoc) : null;
    const nextPointer: AttendancePolicyPointerDoc = {
      companyId: 'MSIR',
      activeVersionId: versionId,
      effectiveFrom,
      updatedAt: nowIso,
      updatedBy: params.actorEmployeeId,
    };

    const migrationState: AttendanceMigrationStateDoc = {
      companyId: 'MSIR',
      status: 'Completed',
      lastEmployeeCursorId: null,
      employeesProcessed: 0,
      assignmentsBackfilled: 0,
      shiftAssignmentBackfillCompleted: existingMigration?.shiftAssignmentBackfillCompleted ?? false,
      msirMigrated: true,
      msirSeededVersionId: versionId,
      msirPreviousPointer: prevPointer,
      verifiedAt: nowIso,
      updatedAt: nowIso,
      updatedBy: params.actorEmployeeId,
    };

    tx.set(counterRef, {
      effectiveFrom,
      lastSeq: nextSeq,
      updatedAt: nowIso,
      updatedBy: params.actorEmployeeId,
    } satisfies AttendancePolicyDateCounterDoc);
    tx.create(versionRef, versionDoc);
    tx.set(pointerRef, nextPointer);
    tx.set(migrationRef, migrationState);

    appendAuditLogInTx(tx, db, {
      companyId: 'MSIR',
      actorEmployeeId: params.actorEmployeeId,
      actorRole: params.actorRole,
      action: 'MSIR_ATTENDANCE_POLICY_MIGRATED',
      targetType: 'settings',
      targetId: `attendance_policy:${versionId}`,
      ipAddress: params.ipAddress,
      before: prevPointer,
      after: nextPointer,
    });

    return {
      migrated: true,
      skipped: false,
      versionId,
      migrationState,
    };
  });
}

export async function rollbackMsirAttendancePolicy(
  db: Firestore,
  params: {
    actorEmployeeId: string;
    actorRole: string;
    ipAddress?: string;
    reason?: string;
  }
): Promise<{ rolledBack: boolean; migrationState: AttendanceMigrationStateDoc }> {
  const pointerRef = db.doc(`companies/MSIR/settings/attendance_policy`);
  const migrationRef = db.doc(`companies/MSIR/attendance_migrations/state`);
  const nowIso = new Date().toISOString();

  return db.runTransaction(async (tx) => {
    const [pointerSnap, migrationSnap] = await Promise.all([tx.get(pointerRef), tx.get(migrationRef)]);
    if (!migrationSnap.exists) {
      throw makeHttpError('No MSIR migration record found to roll back.', 404);
    }
    const prevMig = migrationSnap.data() as AttendanceMigrationStateDoc;
    if (!prevMig.msirMigrated) {
      return { rolledBack: false, migrationState: prevMig };
    }

    const prevPointer = prevMig.msirPreviousPointer ?? null;
    if (prevPointer) {
      tx.set(pointerRef, { ...prevPointer, updatedAt: nowIso, updatedBy: params.actorEmployeeId });
    } else if (pointerSnap.exists) {
      tx.delete(pointerRef);
    }

    const nextMig: AttendanceMigrationStateDoc = {
      ...prevMig,
      status: 'RolledBack',
      msirMigrated: false,
      updatedAt: nowIso,
      updatedBy: params.actorEmployeeId,
    };
    tx.set(migrationRef, nextMig);

    appendAuditLogInTx(tx, db, {
      companyId: 'MSIR',
      actorEmployeeId: params.actorEmployeeId,
      actorRole: params.actorRole,
      action: 'MSIR_ATTENDANCE_POLICY_MIGRATION_ROLLED_BACK',
      targetType: 'settings',
      targetId: `attendance_policy:${prevMig.msirSeededVersionId || 'MSIR'}`,
      ipAddress: params.ipAddress,
      before: pointerSnap.exists ? pointerSnap.data() : null,
      after: prevPointer,
      details: { reason: params.reason || 'Operator rollback' },
    });

    return { rolledBack: true, migrationState: nextMig };
  });
}

export async function handleAttendancePolicyRequest(req: VercelRequest, res: VercelResponse) {
  let caller;
  try {
    caller = await requireVerifiedCaller(req, ['admin']);
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 401, {
      error: err?.message || 'Forbidden: Company Admin access required.',
    });
  }

  const db = getAdminDb();

  if (req.method === 'GET') {
    try {
      const requestedCompanyId = String((req.query as Record<string, any>)?.companyId || '').trim();
      if (requestedCompanyId && requestedCompanyId !== caller.companyId) {
        return sendJson(res, 403, { error: 'Forbidden: cross-company attendance policy access denied.' });
      }
      const [pointerSnap, versionsSnap, migrationSnap, authoritativeTz] = await Promise.all([
        db.doc(`companies/${caller.companyId}/settings/attendance_policy`).get(),
        db
          .collection(`companies/${caller.companyId}/settings/attendance_policy/versions`)
          .orderBy('effectiveFrom', 'desc')
          .orderBy('sequenceNumber', 'desc')
          .orderBy('createdAt', 'desc')
          .limit(50)
          .get(),
        db.doc(`companies/${caller.companyId}/attendance_migrations/state`).get(),
        resolveTenantAuthoritativeTimezone(db, caller.companyId).catch(() => null),
      ]);

      const pointer = pointerSnap.exists ? (pointerSnap.data() as AttendancePolicyPointerDoc) : null;
      const versions = versionsSnap.docs.map((d) => d.data() as AttendancePolicyVersionConfig);
      const pointerVersion = pointer
        ? versions.find((v) => v.versionId === pointer.activeVersionId) || null
        : null;
      const companyTodayStr = authoritativeTz
        ? getCompanyNowParts(authoritativeTz).dateStr
        : getCompanyNowParts(pointerVersion?.timezone || 'UTC').dateStr;
      const effectiveVersion =
        versions.find((v) => v.effectiveFrom <= companyTodayStr) || null;
      const scheduledFutureVersions = versions.filter((v) => v.effectiveFrom > companyTodayStr);

      return sendJson(res, 200, {
        companyId: caller.companyId,
        pointer,
        effectiveVersion,
        activeVersion: effectiveVersion || pointerVersion,
        scheduledFutureVersions,
        versions,
        migrationState: migrationSnap.exists ? (migrationSnap.data() as AttendanceMigrationStateDoc) : null,
      });
    } catch (err: any) {
      return sendJson(res, err?.statusCode || 500, {
        error: err?.message || 'Unable to load attendance policy.',
      });
    }
  }

  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }

  const body = (req.body || {}) as Record<string, any>;
  if (body.companyId && String(body.companyId).trim() !== caller.companyId) {
    return sendJson(res, 403, { error: 'Forbidden: cross-company attendance policy update denied.' });
  }

  const action = String(body.action || 'publish').trim();
  const ipAddress = getClientIp(req);

  try {
    if (action === 'migrate_msir') {
      if (caller.companyId !== 'MSIR') {
        return sendJson(res, 403, { error: 'Forbidden: MSIR migration can only be executed by MSIR Company Admin.' });
      }
      const result = await migrateMsirAttendancePolicy(db, {
        companyId: caller.companyId,
        actorEmployeeId: caller.employeeId,
        actorRole: caller.role,
        ipAddress,
      });
      return sendJson(res, 200, { success: true, ...result });
    }

    if (action === 'rollback_msir') {
      if (caller.companyId !== 'MSIR') {
        return sendJson(res, 403, { error: 'Forbidden: MSIR rollback can only be executed by MSIR Company Admin.' });
      }
      const result = await rollbackMsirAttendancePolicy(db, {
        actorEmployeeId: caller.employeeId,
        actorRole: caller.role,
        ipAddress,
        reason: typeof body.reason === 'string' ? body.reason : undefined,
      });
      return sendJson(res, 200, { success: true, ...result });
    }

    if (action !== 'publish') {
      return sendJson(res, 400, { error: `Invalid attendance-policy action "${action}".` });
    }

    const rawPolicy = (body.policy && typeof body.policy === 'object' ? body.policy : body) as Record<string, any>;
    const validated = validateAttendancePolicyInput(rawPolicy);
    const result = await publishAttendancePolicyVersion(db, {
      companyId: caller.companyId,
      actorEmployeeId: caller.employeeId,
      actorRole: caller.role,
      ipAddress,
      input: validated,
      expectedActiveVersionId:
        body.expectedActiveVersionId !== undefined
          ? body.expectedActiveVersionId === null
            ? null
            : String(body.expectedActiveVersionId || '').trim()
          : rawPolicy.expectedActiveVersionId !== undefined
            ? rawPolicy.expectedActiveVersionId === null
              ? null
              : String(rawPolicy.expectedActiveVersionId || '').trim()
            : undefined,
    });

    return sendJson(res, 200, {
      success: true,
      ...result,
    });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Unable to process attendance policy request.',
      ...(err?.code ? { code: err.code } : {}),
    });
  }
}
