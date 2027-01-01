import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  dispatchNotificationSafely,
  resolveApproverRecipients,
} from '../_lib/notificationService';
import {
  appendAuditLogInTx,
  getAdminDb,
  getClientIp,
  getCompanyNowParts,
  normalizeOptionalEmployeeId,
  requireVerifiedCaller,
  sendJson,
} from '../_lib/firebaseAdmin.js';
import { handleAbsenceProcessing } from './_absenceProcessor.js';
import { handleBillingCron } from '../saas/_billingAutomation.js';
import {
  loadEffectiveAttendancePolicyVersionInTx,
  resolveAuthorizedLocationPolicy,
  resolveTenantAuthoritativeTimezone,
  validateEffectivePolicyTimezone,
} from '../admin/_attendanceFoundation.js';
import { loadEmployeeShiftsForDateInTx } from '../admin/_shiftAssignments.js';
import {
  IDEMPOTENCY_KEY_REGEX,
  processBreakPunchInTx,
  syncMultiShiftCanonicalRollupInTx,
  validateAndAuthorizeBreakLocation,
} from './_breakAndShiftEngine.js';
import type {
  AttendancePolicyVersionConfig,
  AttendanceShiftDefinition,
  LocationType,
} from '../../src/types/index.js';
import {
  addCalendarDaysIso,
  computeBreakDeductionMinutes,
  computeOvertimeMinutes,
  isLeaveActiveOnDate,
  parseHhMmToMinutes,
  resolveDailyAttendanceStatus,
  resolvePolicyForDate,
} from '../../src/utils/attendanceStatusEngine.js';

const DEFAULT_MAX_GPS_ACCURACY_METERS = 2000;
const DEFAULT_GEOFENCE_RADIUS_METERS = 2000;

const VALID_LOCATION_TYPES = new Set(['Office', 'Client On-Site', 'Field Work', 'Work From Home']);
const DISALLOWED_COORDINATE_SOURCES = new Set(['Office Geofence', 'Manual Pinpoint', 'Preset', 'Mock']);

export interface PunchLocationValidationInput {
  location?: {
    latitude?: number;
    longitude?: number;
    accuracy?: number;
    locationType?: string;
    source?: string;
    isPresetCoordinates?: boolean;
  };
  empData: Record<string, any>;
  settings?: Record<string, any>;
  policyVersion?: AttendancePolicyVersionConfig | null;
  shift?: AttendanceShiftDefinition | null;
}

export interface ValidatedPunchPolicyResult {
  lat: number;
  lng: number;
  accuracy: number;
  locationType: LocationType;
  distance: number;
  maxRadius: number;
  isWithin: boolean;
  isFieldAuthorized: boolean;
  officeGeofenceEnforced: boolean;
  allowedLocationModes: Set<LocationType>;
  source: 'GPS (High Accuracy)' | 'Browser Geolocation';
}

export function validatePunchPolicyAndLocation(
  input: PunchLocationValidationInput
): ValidatedPunchPolicyResult {
  const { location, empData, settings = {}, policyVersion = null, shift = null } = input;

  if (
    location?.isPresetCoordinates === true ||
    (typeof location?.source === 'string' && DISALLOWED_COORDINATE_SOURCES.has(location.source))
  ) {
    const err: any = new Error(
      'Client preset or manually pinpointed coordinates are not allowed. Live device GPS is required.'
    );
    err.statusCode = 400;
    throw err;
  }

  const lat = Number(location?.latitude);
  const lng = Number(location?.longitude);
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180 ||
    (lat === 0 && lng === 0)
  ) {
    const err: any = new Error('Valid live device GPS coordinates are required to mark attendance.');
    err.statusCode = 400;
    throw err;
  }

  const gp = policyVersion?.geofencePolicy;
  const maxAccuracy = Number(gp?.maxGpsAccuracyMeters ?? settings.maxGpsAccuracyMeters ?? DEFAULT_MAX_GPS_ACCURACY_METERS);
  const rawAcc = location?.accuracy;
  const accuracy = rawAcc === undefined ? 25 : Number(rawAcc);
  if (!Number.isFinite(accuracy) || accuracy <= 0 || accuracy > maxAccuracy) {
    const err: any = new Error(
      `Live GPS accuracy must be between 1m and ${maxAccuracy}m (received ${String(rawAcc)}). Move to an open area and retry GPS.`
    );
    err.statusCode = 400;
    throw err;
  }

  const rawType = location?.locationType || 'Office';
  if (!VALID_LOCATION_TYPES.has(rawType)) {
    const err: any = new Error('Invalid work location category.');
    err.statusCode = 400;
    throw err;
  }
  const locationType = rawType as LocationType;

  // Resolve server-authorized location modes and Office geofence enforcement independently.
  // Field-work authorization NEVER bypasses the Office geofence when locationType === 'Office'.
  const effectivePolicyForAuth: Pick<AttendancePolicyVersionConfig, 'geofencePolicy'> = policyVersion
    ? policyVersion
    : {
      geofencePolicy: {
        officeLatitude: typeof settings.officeLatitude === 'number' ? settings.officeLatitude : null,
        officeLongitude: typeof settings.officeLongitude === 'number' ? settings.officeLongitude : null,
        officeAddress: typeof settings.officeAddress === 'string' ? settings.officeAddress : null,
        geofenceRadiusMeters: Number(settings.geofenceRadiusMeters ?? DEFAULT_GEOFENCE_RADIUS_METERS),
        maxGpsAccuracyMeters: maxAccuracy,
        enforceOfficeGeofence: settings.enforceOfficeGeofence !== false,
        allowRestrictedFieldWork: Boolean(settings.allowRestrictedFieldWork),
        defaultAllowedLocationModes: Array.isArray(settings.defaultAllowedLocationModes)
          ? settings.defaultAllowedLocationModes
          : ['Office'],
      },
    };
  const defaultShift = policyVersion?.shifts?.find((s) => s.shiftId === policyVersion.defaultShiftId) || null;
  const authPolicy = resolveAuthorizedLocationPolicy({
    policy: effectivePolicyForAuth,
    shift: shift ?? defaultShift,
    empData,
  });

  if (!authPolicy.allowedLocationModes.has(locationType)) {
    const err: any = new Error(
      `Unauthorized work category "${locationType}". Permitted modes: ${Array.from(authPolicy.allowedLocationModes).join(', ')}.`
    );
    err.statusCode = 403;
    throw err;
  }

  const isFieldAuthorized =
    authPolicy.allowedLocationModes.has('Client On-Site') ||
    authPolicy.allowedLocationModes.has('Field Work') ||
    authPolicy.allowedLocationModes.has('Work From Home');

  const rawOfficeLat = gp?.officeLatitude ?? settings.officeLatitude;
  const rawOfficeLng = gp?.officeLongitude ?? settings.officeLongitude;
  const hasOfficeCoords =
    typeof rawOfficeLat === 'number' &&
    Number.isFinite(rawOfficeLat) &&
    typeof rawOfficeLng === 'number' &&
    Number.isFinite(rawOfficeLng);

  if (locationType === 'Office' && !hasOfficeCoords && authPolicy.officeGeofenceEnforced) {
    const err: any = new Error(
      'Company office geofence coordinates are not configured. Ask Company Admin to configure Attendance Policy.'
    );
    err.statusCode = 400;
    throw err;
  }

  const officeLat = hasOfficeCoords ? Number(rawOfficeLat) : lat;
  const officeLng = hasOfficeCoords ? Number(rawOfficeLng) : lng;
  const maxRadius = Number(gp?.geofenceRadiusMeters ?? settings.geofenceRadiusMeters ?? DEFAULT_GEOFENCE_RADIUS_METERS);
  const distance = haversineMeters(lat, lng, officeLat, officeLng);
  const isWithin = hasOfficeCoords ? distance <= maxRadius : true;

  if (locationType === 'Office' && !isWithin && authPolicy.officeGeofenceEnforced) {
    const err: any = new Error(
      `Outside permitted office geofence (${distance}m away, max ${maxRadius}m). Move inside the permitted perimeter to mark attendance.`
    );
    err.statusCode = 403;
    throw err;
  }

  return {
    lat,
    lng,
    accuracy,
    locationType,
    distance,
    maxRadius,
    isWithin,
    isFieldAuthorized,
    officeGeofenceEnforced: authPolicy.officeGeofenceEnforced,
    allowedLocationModes: authPolicy.allowedLocationModes,
    source: location?.source === 'GPS (High Accuracy)' ? 'GPS (High Accuracy)' : 'Browser Geolocation',
  };
}

function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371e3;
  const phi1 = (lat1 * Math.PI) / 180;
  const phi2 = (lat2 * Math.PI) / 180;
  const dPhi = ((lat2 - lat1) * Math.PI) / 180;
  const dLambda = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dPhi / 2) * Math.sin(dPhi / 2) +
    Math.cos(phi1) * Math.cos(phi2) * Math.sin(dLambda / 2) * Math.sin(dLambda / 2);
  return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const rawUrl = String(req.url || '');
  const op = String((req.query as any)?.op || '').trim();
  const bodyAction = String((req.body as any)?.action || '').trim();
  if (
    op === 'process-absences' ||
    rawUrl.includes('/api/attendance/process-absences') ||
    bodyAction === 'process_absences' ||
    bodyAction === 'retry_failed' ||
    bodyAction === 'get_absence_runs'
  ) {
    return handleAbsenceProcessing(req, res);
  }
  if (op === 'process-billing' || rawUrl.includes('/api/attendance/process-billing')) {
    return handleBillingCron(req, res);
  }

  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }

  let caller;
  try {
    caller = await requireVerifiedCaller(req, ['employee', 'manager']);
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 401, { error: err?.message || 'Unauthorized' });
  }

  const { action, location, shiftId: requestedShiftId, idempotencyKey, eventTimestampMs } = (req.body || {}) as {
    action?: 'check-in' | 'check-out' | 'break_start' | 'break_end';
    shiftId?: string;
    idempotencyKey?: string;
    eventTimestampMs?: number;
    location?: {
      lat?: number;
      lng?: number;
      latitude?: number;
      longitude?: number;
      accuracy?: number;
      accuracyMeters?: number;
      address?: string;
      city?: string;
      locationType?: 'Office' | 'Client On-Site' | 'Field Work' | 'Work From Home';
      siteName?: string;
      notes?: string;
      source?: string;
    };
  };

  if (action !== 'check-in' && action !== 'check-out' && action !== 'break_start' && action !== 'break_end') {
    return sendJson(res, 400, { error: 'Action must be check-in, check-out, break_start, or break_end.' });
  }

  const db = getAdminDb();
  const settingsRef = db.doc(`companies/${caller.companyId}/settings/attendance`);
  let companyTz: string;
  try {
    companyTz = await resolveTenantAuthoritativeTimezone(db, caller.companyId);
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 400, {
      error: err?.message || 'Invalid tenant attendance timezone configuration.',
    });
  }
  const ist = getCompanyNowParts(companyTz);
  const empRef = db.doc(`companies/${caller.companyId}/employees/${caller.employeeId}`);

  // Break punch flow (break_start / break_end)
  if (action === 'break_start' || action === 'break_end') {
    const cleanIdemKey = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
    if (!IDEMPOTENCY_KEY_REGEX.test(cleanIdemKey)) {
      return sendJson(res, 400, {
        error: 'Valid idempotencyKey (8-64 alphanumeric, underscore, or hyphen characters) is required.',
        code: 'INVALID_IDEMPOTENCY_KEY',
      });
    }
    const resolvedEventMs =
      eventTimestampMs !== undefined
        ? Number.isSafeInteger(eventTimestampMs)
          ? Number(eventTimestampMs)
          : NaN
        : ist.nowMs;
    if (!Number.isFinite(resolvedEventMs)) {
      return sendJson(res, 400, { error: 'eventTimestampMs must be a safe integer epoch millisecond.' });
    }

    const yesterdayStr = addCalendarDaysIso(ist.dateStr, -1);
    const cleanShiftId = requestedShiftId ? String(requestedShiftId).trim() : '';

    try {
      const breakOut = await db.runTransaction(async (tx) => {
        const [empSnap, settingsSnap, todayPolicyVersion, yesterdayPolicyVersion] = await Promise.all([
          tx.get(empRef),
          tx.get(settingsRef),
          loadEffectiveAttendancePolicyVersionInTx(tx, db, caller.companyId, ist.dateStr),
          loadEffectiveAttendancePolicyVersionInTx(tx, db, caller.companyId, yesterdayStr),
        ]);
        if (!empSnap.exists) {
          const err: any = new Error('Employee profile not found.');
          err.statusCode = 404;
          throw err;
        }
        const empData = empSnap.data() || {};
        if (empData.status === 'Inactive') {
          const err: any = new Error('Inactive employees cannot record breaks.');
          err.statusCode = 403;
          throw err;
        }
        const settings = settingsSnap.data() || {};
        const txTz = validateEffectivePolicyTimezone(
          todayPolicyVersion,
          settingsSnap.exists ? settings : null
        );
        if (txTz !== companyTz) {
          const err: any = new Error('Tenant attendance timezone changed during request; please retry.');
          err.statusCode = 409;
          throw err;
        }

        const todayShifts = await loadEmployeeShiftsForDateInTx(
          tx,
          db,
          caller.companyId,
          caller.employeeId,
          ist.dateStr,
          todayPolicyVersion,
          settings,
          companyTz
        );
        const yesterdayShifts = await loadEmployeeShiftsForDateInTx(
          tx,
          db,
          caller.companyId,
          caller.employeeId,
          yesterdayStr,
          yesterdayPolicyVersion,
          settings,
          companyTz
        );

        const candidateDocIds: string[] = [];
        if (cleanShiftId) {
          candidateDocIds.push(`${caller.employeeId}_${ist.dateStr}__${cleanShiftId}`);
          candidateDocIds.push(`${caller.employeeId}_${yesterdayStr}__${cleanShiftId}`);
        } else {
          for (const s of todayShifts) {
            candidateDocIds.push(`${caller.employeeId}_${ist.dateStr}__${s.shift.shiftId}`);
          }
          for (const s of yesterdayShifts) {
            candidateDocIds.push(`${caller.employeeId}_${yesterdayStr}__${s.shift.shiftId}`);
          }
        }
        candidateDocIds.push(`${caller.employeeId}_${ist.dateStr}`);
        candidateDocIds.push(`${caller.employeeId}_${yesterdayStr}`);

        const candidateSnaps = await Promise.all(
          Array.from(new Set(candidateDocIds)).map((id) =>
            tx.get(db.doc(`companies/${caller.companyId}/attendance/${id}`))
          )
        );
        const openBreakSnaps = candidateSnaps.filter(
          (s) => s.exists && s.data()?.checkIn && !s.data()?.checkOut
        );
        if (!cleanShiftId && openBreakSnaps.length > 1) {
          const err: any = new Error('Multiple open shifts found; specify shiftId for break punch.');
          err.statusCode = 400;
          err.code = 'AMBIGUOUS_SHIFT_SELECTION';
          throw err;
        }
        const openSnap = openBreakSnaps[0];
        const targetRef = openSnap
          ? openSnap.ref
          : db.doc(`companies/${caller.companyId}/attendance/${candidateDocIds[0]}`);
        const targetData = openSnap?.data();
        const targetDate = targetData?.date || ist.dateStr;
        const targetShiftId = String(targetData?.shiftId || cleanShiftId || todayShifts[0]?.shift.shiftId || 'DEFAULT');
        const shiftPool = targetDate === yesterdayStr ? yesterdayShifts : todayShifts;
        const resolvedShift =
          shiftPool.find((s) => s.shift.shiftId === targetShiftId)?.shift || shiftPool[0]?.shift;
        const targetPolicy = targetDate === yesterdayStr ? yesterdayPolicyVersion : todayPolicyVersion;

        const normalizedLoc = validateAndAuthorizeBreakLocation({
          rawLocation: location,
          empData,
          settings,
          policyVersion: targetPolicy,
          shift: resolvedShift,
        });

        return processBreakPunchInTx({
          tx,
          db,
          attRef: targetRef,
          companyId: caller.companyId,
          employeeId: caller.employeeId,
          actorRole: caller.role,
          ipAddress: getClientIp(req),
          action,
          idempotencyKey: cleanIdemKey,
          shift: resolvedShift,
          normalizedLocation: normalizedLoc,
          eventTimestampMs: resolvedEventMs,
          fingerprintEventMs: eventTimestampMs !== undefined ? resolvedEventMs : null,
          timeZone: companyTz,
        });
      });
      return sendJson(res, breakOut.statusCode, breakOut.body);
    } catch (err: any) {
      return sendJson(res, err?.statusCode || 500, {
        error: err?.message || 'Break punch failed.',
        ...(err?.code ? { code: err.code } : {}),
      });
    }
  }

  const lat = Number(location?.latitude);
  const lng = Number(location?.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) {
    return sendJson(res, 400, { error: 'Valid GPS coordinates are required to mark attendance.' });
  }

  const yesterdayStr = addCalendarDaysIso(ist.dateStr, -1);
  const cleanRequestedShiftId = requestedShiftId ? String(requestedShiftId).trim() : '';
  const hasProvidedIdemKey = idempotencyKey !== undefined && idempotencyKey !== null && idempotencyKey !== '';
  const cleanPunchIdempotencyKey = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
  if (hasProvidedIdemKey && !IDEMPOTENCY_KEY_REGEX.test(cleanPunchIdempotencyKey)) {
    return sendJson(res, 400, {
      error: 'Valid idempotencyKey (8-64 alphanumeric, underscore, or hyphen characters) is required.',
      code: 'INVALID_IDEMPOTENCY_KEY',
    });
  }
  const activePunchIdempotencyKey = cleanPunchIdempotencyKey || null;

  try {
    let weeklyOffCheckoutInfo: {
      docId: string;
      dateStr: string;
      employeeName: string;
      managerEmployeeId: string | null;
    } | null = null;
    const result = await db.runTransaction(async (tx) => {
      const [empSnap, settingsSnap, policyVersion, yesterdayPolicyVersion, approvedLeavesSnap] = await Promise.all([
        tx.get(empRef),
        tx.get(settingsRef),
        loadEffectiveAttendancePolicyVersionInTx(tx, db, caller.companyId, ist.dateStr),
        action === 'check-out'
          ? loadEffectiveAttendancePolicyVersionInTx(tx, db, caller.companyId, yesterdayStr)
          : Promise.resolve(null),
        action === 'check-in'
          ? tx.get(
            db
              .collection(`companies/${caller.companyId}/leave_requests`)
              .where('employeeId', '==', caller.employeeId)
              .where('status', '==', 'Approved')
          )
          : Promise.resolve(null),
      ]);

      const locationType = location?.locationType || 'Office';
      if (typeof locationType === 'string' && !VALID_LOCATION_TYPES.has(locationType)) {
        const err: any = new Error('Invalid work location category.');
        err.statusCode = 400;
        throw err;
      }

      if (!empSnap.exists) {
        const err: any = new Error('Employee profile not found.');
        err.statusCode = 404;
        throw err;
      }
      const empData = empSnap.data() || {};
      if (empData.status === 'Inactive') {
        const err: any = new Error('Inactive employees cannot mark attendance.');
        err.statusCode = 403;
        throw err;
      }

      const joiningDate = String(empData.joiningDate || '').trim();
      if (joiningDate && ist.dateStr < joiningDate) {
        const err: any = new Error(
          `Cannot mark attendance on ${ist.dateStr} prior to your joining date (${joiningDate}).`
        );
        err.statusCode = 400;
        throw err;
      }
      const relievingDate = String(empData.relievingDate || '').trim();
      if (relievingDate && ist.dateStr > relievingDate) {
        const err: any = new Error(
          `Cannot mark attendance on ${ist.dateStr} after your relieving date (${relievingDate}).`
        );
        err.statusCode = 400;
        throw err;
      }

      const settings = settingsSnap.data() || {};
      const txTz = validateEffectivePolicyTimezone(
        policyVersion,
        settingsSnap.exists ? settings : null
      );
      if (txTz !== companyTz) {
        const err: any = new Error('Tenant attendance timezone changed during request; please retry.');
        err.statusCode = 409;
        throw err;
      }
      const goLiveDate = String(
        policyVersion?.attendanceGoLiveDate || settings.attendanceGoLiveDate || ''
      ).trim();
      if (goLiveDate && /^\d{4}-\d{2}-\d{2}$/.test(goLiveDate) && ist.dateStr < goLiveDate) {
        const err: any = new Error(
          `Cannot mark attendance on ${ist.dateStr} prior to company Attendance Go-Live Date (${goLiveDate}).`
        );
        err.statusCode = 400;
        throw err;
      }
      const normManagerId = normalizeOptionalEmployeeId(empData.managerEmployeeId);
      const todayShifts = await loadEmployeeShiftsForDateInTx(
        tx,
        db,
        caller.companyId,
        caller.employeeId,
        ist.dateStr,
        policyVersion,
        settings,
        companyTz
      );
      const isMultiShiftDay = Boolean(policyVersion?.allowMultipleShiftsPerDay) || todayShifts.length > 1;

      const buildPunchLocationRecord = (
        validated: ValidatedPunchPolicyResult,
        pv: AttendancePolicyVersionConfig | null | undefined
      ) => ({
        latitude: validated.lat,
        longitude: validated.lng,
        accuracy: validated.accuracy,
        address: (
          location?.address ||
          pv?.geofencePolicy?.officeAddress ||
          settings.officeAddress ||
          'Verified GPS Location'
        ).slice(0, 240),
        city: (location?.city || '').slice(0, 80),
        locationType: validated.locationType,
        ...(location?.siteName ? { siteName: String(location.siteName).slice(0, 120) } : {}),
        ...(location?.notes ? { notes: String(location.notes).slice(0, 240) } : {}),
        source: validated.source,
        timestamp: ist.timeFormatted,
        mapsUrl: `https://www.google.com/maps?q=${validated.lat},${validated.lng}`,
        isWithinGeofence: validated.isWithin,
        policyCompliant:
          validated.locationType === 'Office'
            ? validated.isWithin || !validated.officeGeofenceEnforced
            : validated.allowedLocationModes.has(validated.locationType),
        geofenceDistance: validated.distance,
        permittedRadius: validated.maxRadius,
      });

      if (action === 'check-in') {
        const selectedShift = cleanRequestedShiftId
          ? todayShifts.find((s) => s.shift.shiftId === cleanRequestedShiftId)
          : todayShifts.length === 1
            ? todayShifts[0]
            : null;
        if (!selectedShift) {
          const err: any = new Error(
            cleanRequestedShiftId
              ? `Shift "${cleanRequestedShiftId}" is not assigned for ${ist.dateStr}.`
              : `Multiple shifts assigned on ${ist.dateStr}; specify shiftId.`
          );
          err.statusCode = 400;
          if (!cleanRequestedShiftId && todayShifts.length > 1) {
            err.code = 'AMBIGUOUS_SHIFT_SELECTION';
          }
          throw err;
        }

        const resolvedDayPolicy = resolvePolicyForDate(
          (policyVersion || settings) as any,
          ist.dateStr,
          selectedShift.shift.shiftId
        );
        const parsedStartMins = (() => {
          const m = String(resolvedDayPolicy.shiftStart || '')
            .trim()
            .match(/^(\d{1,2}):(\d{2})$/);
          if (!m) return null;
          return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
        })();
        const cutoffMinutes =
          parsedStartMins !== null
            ? parsedStartMins + Number(resolvedDayPolicy.gracePeriodMinutes ?? 0)
            : Number(settings.graceCutoffMinutes ?? 9 * 60 + 10);

        const validated = validatePunchPolicyAndLocation({
          location,
          empData,
          settings,
          policyVersion,
          shift: selectedShift.shift,
        });
        const locRecord = buildPunchLocationRecord(validated, policyVersion);

        const docId = isMultiShiftDay
          ? `${caller.employeeId}_${ist.dateStr}__${selectedShift.shift.shiftId}`
          : `${caller.employeeId}_${ist.dateStr}`;
        const attRef = db.doc(`companies/${caller.companyId}/attendance/${docId}`);
        const siblingShiftIds = isMultiShiftDay
          ? todayShifts
            .map((s) => s.shift.shiftId)
            .filter((sid) => sid && sid !== selectedShift.shift.shiftId)
          : [];
        const [attSnap, ...siblingSnaps] = await Promise.all([
          tx.get(attRef),
          ...siblingShiftIds.map((sid) =>
            tx.get(db.doc(`companies/${caller.companyId}/attendance/${caller.employeeId}_${ist.dateStr}__${sid}`))
          ),
        ]);

        if (attSnap.exists && attSnap.data()?.checkIn) {
          const existingCheckInData = attSnap.data()!;
          if (
            activePunchIdempotencyKey &&
            existingCheckInData.checkInIdempotencyKey === activePunchIdempotencyKey
          ) {
            return { idempotentReplay: true, record: existingCheckInData };
          }
          const err: any = new Error(`Check-in already recorded today (${ist.dateStr}).`);
          err.statusCode = 409;
          throw err;
        }

        // Leave-vs-Attendance Mutual Exclusion: block check-in when full-day Approved Leave covers today
        const blockingFullLeave = approvedLeavesSnap?.docs
          .map((d) => d.data())
          .find((l) => {
            const ltLower = String(l.leaveType || '').toLowerCase();
            const isPerm = l.category === 'Permission' || ltLower.includes('permission');
            const isHalf = ltLower.includes('half day') || Number(l.days) === 0.5;
            if (isPerm || isHalf) return false;
            return isLeaveActiveOnDate(l, ist.dateStr);
          });
        if (blockingFullLeave) {
          const err: any = new Error(
            `Cannot check in on ${ist.dateStr}: mutually exclusive with Approved full-day leave (${blockingFullLeave.leaveType}).`
          );
          err.statusCode = 409;
          throw err;
        }

        const shiftStartMin = parseHhMmToMinutes(selectedShift.shift.startTime);
        const shiftCutoffMinutes =
          shiftStartMin !== null
            ? shiftStartMin + Number(selectedShift.shift.gracePeriodMinutes ?? 0)
            : cutoffMinutes;

        const formatCutoffLabel = (mins: number): string => {
          const clamped = ((Math.round(mins) % 1440) + 1440) % 1440;
          const h24 = Math.floor(clamped / 60);
          const m = clamped % 60;
          const ampm = h24 >= 12 ? 'PM' : 'AM';
          const h12 = h24 % 12 || 12;
          return `${String(h12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${ampm}`;
        };
        const isLateCheckIn =
          resolvedDayPolicy.latePolicy?.countTowardsReporting !== false &&
          ist.minutesSinceMidnight > shiftCutoffMinutes;
        const lateMinutes = isLateCheckIn ? Math.max(0, ist.minutesSinceMidnight - shiftCutoffMinutes) : 0;
        const punchStatus = 'Present';
        const record = {
          id: docId,
          companyId: caller.companyId,
          employeeId: caller.employeeId,
          employeeName: empData.fullName || caller.employeeId,
          managerEmployeeId: normManagerId,
          date: ist.dateStr,
          dayName: ist.dayName,
          shiftId: selectedShift.shift.shiftId,
          shiftStartUtcMs: selectedShift.startUtcMs,
          shiftEndUtcMs: selectedShift.endUtcMs,
          timezone: companyTz,
          isOvernight: selectedShift.isOvernight,
          recordKind: isMultiShiftDay ? 'shift' : 'single_shift',
          checkIn: ist.timeFormatted,
          checkInTimestampMs: ist.nowMs,
          ...(activePunchIdempotencyKey ? { checkInIdempotencyKey: activePunchIdempotencyKey } : {}),
          checkOut: null,
          checkOutTimestampMs: null,
          workingHours: 'In Progress',
          workingMinutes: 0,
          grossWorkedMinutes: 0,
          deductedBreakMinutes: 0,
          netWorkedMinutes: 0,
          nextBreakSeq: 1,
          breaks: [],
          activeBreakId: null,
          totalBreakMinutes: 0,
          breakDuration: '-',
          status: punchStatus,
          isLate: isLateCheckIn,
          lateMinutes,
          overtimeMinutes: 0,
          overtimeStatus: 'None',
          approvedOvertimeMinutes: 0,
          location: locRecord.address,
          locationData: locRecord,
          mapsUrl: locRecord.mapsUrl,
          note: isLateCheckIn
            ? `Late Check-In at ${ist.timeFormatted} (after ${formatCutoffLabel(shiftCutoffMinutes)} cutoff)`
            : `On-Time Check-In at ${ist.timeFormatted}`,
        };

        tx.set(attRef, record);
        if (isMultiShiftDay && todayShifts.length > 1) {
          const siblingDocs: Array<Record<string, any>> = siblingSnaps
            .filter((s) => s.exists && s.data()?.recordKind === 'shift')
            .map((s) => s.data()!);
          siblingDocs.push(record);
          await syncMultiShiftCanonicalRollupInTx({
            tx,
            db,
            companyId: caller.companyId,
            employeeId: caller.employeeId,
            employeeName: empData.fullName || caller.employeeId,
            managerEmployeeId: normManagerId,
            joiningDate: empData.joiningDate,
            relievingDate: empData.relievingDate,
            shiftDate: ist.dateStr,
            dayName: ist.dayName,
            policyVersion,
            settings,
            shiftDocs: siblingDocs,
            expectedShiftCount: todayShifts.length,
            nowIst: { dateStr: ist.dateStr, minutesSinceMidnight: ist.minutesSinceMidnight },
          });
        }
        tx.update(empRef, {
          todayDate: ist.dateStr,
          todayStatus: punchStatus,
          todayCheckIn: ist.timeFormatted,
          todayCheckOut: null,
          todayLocation: locRecord.address,
          todayLocationType: locRecord.locationType,
          todayCoordinates: { lat: validated.lat, lng: validated.lng },
          todayMapsUrl: locRecord.mapsUrl,
          isWithinGeofence: locRecord.isWithinGeofence,
          geofenceDistance: validated.distance,
          updatedAt: new Date().toISOString(),
        });

        appendAuditLogInTx(tx, db, {
          companyId: caller.companyId,
          actorEmployeeId: caller.employeeId,
          actorRole: caller.role,
          action: 'ATTENDANCE_CHECK_IN',
          targetType: 'attendance',
          targetId: docId,
          ipAddress: getClientIp(req),
          before: attSnap.exists
            ? {
              status: attSnap.data()?.status || null,
              checkIn: attSnap.data()?.checkIn || null,
              checkOut: attSnap.data()?.checkOut || null,
            }
            : null,
          after: {
            status: punchStatus,
            checkIn: ist.timeFormatted,
            checkOut: null,
            locationType: locRecord.locationType,
            shiftId: selectedShift.shift.shiftId,
          },
          details: { date: ist.dateStr, status: punchStatus, locationType: locRecord.locationType },
        });

        return record;
      }

      // Check-out flow: inspect today first, then 1 calendar day back for open overnight punch
      const yesterdayShifts = await loadEmployeeShiftsForDateInTx(
        tx,
        db,
        caller.companyId,
        caller.employeeId,
        yesterdayStr,
        yesterdayPolicyVersion,
        settings,
        companyTz
      );
      const checkoutCandidateIds: string[] = [];
      if (cleanRequestedShiftId) {
        checkoutCandidateIds.push(`${caller.employeeId}_${ist.dateStr}__${cleanRequestedShiftId}`);
        checkoutCandidateIds.push(`${caller.employeeId}_${yesterdayStr}__${cleanRequestedShiftId}`);
      }
      for (const s of todayShifts) {
        checkoutCandidateIds.push(`${caller.employeeId}_${ist.dateStr}__${s.shift.shiftId}`);
      }
      checkoutCandidateIds.push(`${caller.employeeId}_${ist.dateStr}`);
      for (const s of yesterdayShifts) {
        checkoutCandidateIds.push(`${caller.employeeId}_${yesterdayStr}__${s.shift.shiftId}`);
      }
      checkoutCandidateIds.push(`${caller.employeeId}_${yesterdayStr}`);

      const uniqueCandidateIds = Array.from(new Set(checkoutCandidateIds));
      const candidateSnaps = await Promise.all(
        uniqueCandidateIds.map((id) => tx.get(db.doc(`companies/${caller.companyId}/attendance/${id}`)))
      );

      const openCheckoutSnaps = candidateSnaps.filter(
        (s) => s.exists && s.data()?.checkIn && !s.data()?.checkOut
      );
      if (!cleanRequestedShiftId && openCheckoutSnaps.length > 1) {
        const err: any = new Error('Multiple open shifts found; specify shiftId to check out.');
        err.statusCode = 400;
        err.code = 'AMBIGUOUS_SHIFT_SELECTION';
        throw err;
      }
      let attSnap = openCheckoutSnaps[0] || null;
      if (!attSnap) {
        if (activePunchIdempotencyKey) {
          const idempotentClosedSnap = candidateSnaps.find(
            (s) => s.exists && s.data()?.checkOut && s.data()?.checkOutIdempotencyKey === activePunchIdempotencyKey
          );
          if (idempotentClosedSnap) {
            return { idempotentReplay: true, record: idempotentClosedSnap.data()! };
          }
        }
        const alreadyClosed = candidateSnaps.find((s) => s.exists && s.data()?.date === ist.dateStr && s.data()?.checkOut);
        if (alreadyClosed) {
          const err: any = new Error(`Check-out already completed today at ${alreadyClosed.data()!.checkOut}.`);
          err.statusCode = 409;
          throw err;
        }
        const err: any = new Error('Cannot check out before checking in.');
        err.statusCode = 400;
        throw err;
      }

      const existing = attSnap.data()!;
      const attRef = attSnap.ref;
      const docId = attRef.id;
      const autoOtId = `OT_AUTO_${docId}`;
      const autoOtRef = db.doc(`companies/${caller.companyId}/overtime_requests/${autoOtId}`);
      const autoOtSnap = await tx.get(autoOtRef);
      const attShiftDate = String(existing.date || ist.dateStr);
      const activeShiftPool = attShiftDate === yesterdayStr ? yesterdayShifts : todayShifts;
      const activeShift =
        activeShiftPool.find((s) => s.shift.shiftId === existing.shiftId)?.shift ||
        activeShiftPool[0]?.shift;
      const attPolicyVersion = attShiftDate === yesterdayStr ? yesterdayPolicyVersion : policyVersion;

      const validated = validatePunchPolicyAndLocation({
        location,
        empData,
        settings,
        policyVersion: attPolicyVersion,
        shift: activeShift,
      });
      const locRecord = buildPunchLocationRecord(validated, attPolicyVersion);

      const startMs = Number(existing.checkInTimestampMs || ist.nowMs);
      const maxDurMin = Math.min(960, Number(activeShift?.maxShiftDurationMinutes || 960));
      const elapsedMinutes = Math.max(0, Math.round((ist.nowMs - startMs) / 60000));
      if (attShiftDate !== ist.dateStr && elapsedMinutes > maxDurMin) {
        const err: any = new Error(
          `Overnight shift exceeded maximum ${maxDurMin}m duration; please submit attendance regularization.`
        );
        err.statusCode = 409;
        err.code = 'OVERNIGHT_DURATION_EXCEEDED';
        throw err;
      }

      if (existing.activeBreakId !== null && existing.activeBreakId !== undefined) {
        const err: any = new Error('Active break must be ended before checking out.');
        err.statusCode = 409;
        err.code = 'OPEN_BREAK_MUST_END_BEFORE_CHECKOUT';
        throw err;
      }
      const breaksList = Array.isArray(existing.breaks) ? existing.breaks : [];
      const lastBreak = breaksList[breaksList.length - 1];
      if (lastBreak && lastBreak.breakInAtMs && ist.nowMs < lastBreak.breakInAtMs) {
        const err: any = new Error('Check-out cannot precede the end of the last break.');
        err.statusCode = 400;
        throw err;
      }

      const grossWorkedMinutes = elapsedMinutes;
      const deductedBreakMinutes = computeBreakDeductionMinutes(
        grossWorkedMinutes,
        breaksList,
        activeShift?.breakPolicy
      );
      const netWorkedMinutes = Math.max(0, grossWorkedMinutes - deductedBreakMinutes);
      const workingMinutes = netWorkedMinutes;
      const hrs = Math.floor(workingMinutes / 60);
      const mins = workingMinutes % 60;
      const workingHours = `${hrs}h ${mins}m`;

      const checkoutPolicyInput = attPolicyVersion
        ? {
          ...attPolicyVersion,
          defaultShiftId: activeShift?.shiftId || attPolicyVersion.defaultShiftId,
        }
        : settings;

      const resolvedCheckout = resolveDailyAttendanceStatus({
        employee: {
          employeeId: caller.employeeId,
          joiningDate: empData.joiningDate,
          relievingDate: empData.relievingDate,
        },
        dateStr: attShiftDate,
        nowIst: { dateStr: ist.dateStr, minutesSinceMidnight: ist.minutesSinceMidnight },
        policy: checkoutPolicyInput as any,
        attendanceRecord: {
          ...existing,
          checkOut: ist.timeFormatted,
          checkOutTimestampMs: ist.nowMs,
          workingMinutes,
          status: 'Present',
        } as any,
      });

      const otResult = computeOvertimeMinutes({
        netWorkedMinutes,
        shift: activeShift,
        isWeeklyOff: resolvedCheckout.isWeekend,
        isHoliday: resolvedCheckout.isHoliday,
      });
      const otRequiresApproval = activeShift?.overtimePolicy?.requiresApproval !== false;
      const overtimeStatus =
        otResult.overtimeMinutes > 0 ? (otRequiresApproval ? 'Pending' : 'Approved') : 'None';
      const approvedOvertimeMinutes =
        otResult.overtimeMinutes > 0 && !otRequiresApproval ? otResult.overtimeMinutes : 0;
      const shouldUpsertAutoOt =
        otResult.overtimeMinutes > 0 &&
        !otRequiresApproval &&
        !(autoOtSnap.exists && autoOtSnap.data()?.payrollExportBatchId);

      const storedCheckoutStatus =
        resolvedCheckout.isWeekend && !resolvedCheckout.isHoliday
          ? 'Present'
          : resolvedCheckout.status === 'Holiday' && resolvedCheckout.isWorkedOffDay
            ? 'Present'
            : resolvedCheckout.status === 'Present' ||
              resolvedCheckout.status === 'Half Day' ||
              resolvedCheckout.status === 'Absent'
              ? resolvedCheckout.status
              : 'Present';

      const updatedRecord: Record<string, any> = {
        ...existing,
        managerEmployeeId: normManagerId,
        status: storedCheckoutStatus,
        isLate: resolvedCheckout.isLate,
        lateMinutes: resolvedCheckout.lateMinutes,
        isEarlyDeparture: resolvedCheckout.isEarlyDeparture,
        earlyDepartureMinutes: resolvedCheckout.earlyDepartureMinutes,
        payableDays: resolvedCheckout.payableDays,
        lossOfPayDays: resolvedCheckout.lossOfPayDays,
        checkOut: ist.timeFormatted,
        checkOutTimestampMs: ist.nowMs,
        ...(activePunchIdempotencyKey ? { checkOutIdempotencyKey: activePunchIdempotencyKey } : {}),
        grossWorkedMinutes,
        deductedBreakMinutes,
        netWorkedMinutes,
        workingMinutes,
        workingHours,
        overtimeMinutes: otResult.overtimeMinutes,
        overtimeStatus,
        approvedOvertimeMinutes,
        ...(shouldUpsertAutoOt ? { overtimeRequestId: autoOtId } : {}),
        checkOutLocation: locRecord.address,
        checkOutLocationData: locRecord,
        checkOutMapsUrl: locRecord.mapsUrl,
      };

      tx.set(attRef, updatedRecord);
      if (shouldUpsertAutoOt) {
        const nowAutoIso = new Date().toISOString();
        tx.set(autoOtRef, {
          id: autoOtId,
          companyId: caller.companyId,
          employeeId: caller.employeeId,
          employeeName: String(empData.fullName || caller.employeeId),
          managerEmployeeId: normManagerId,
          date: attShiftDate,
          shiftId: activeShift?.shiftId || existing.shiftId || 'DEFAULT',
          attendanceDocId: docId,
          calculatedOvertimeMinutes: otResult.overtimeMinutes,
          requestedOvertimeMinutes: otResult.overtimeMinutes,
          approvedOvertimeMinutes: otResult.overtimeMinutes,
          netWorkedMinutes,
          reason: 'Auto-approved per shift overtime policy (requiresApproval: false)',
          status: 'Approved',
          autoApproved: true,
          appliedDate: attShiftDate,
          reviewedBy: 'SYSTEM_AUTO_APPROVE',
          reviewedAt: nowAutoIso,
          createdAt: autoOtSnap.exists
            ? String(autoOtSnap.data()?.createdAt || nowAutoIso)
            : nowAutoIso,
          updatedAt: nowAutoIso,
        });
      }
      if (attShiftDate === ist.dateStr) {
        tx.update(empRef, {
          todayStatus: storedCheckoutStatus,
          todayCheckOut: ist.timeFormatted,
          todayCheckOutLocation: locRecord.address,
          todayCheckOutLocationType: locRecord.locationType,
          todayCheckOutCoordinates: { lat: validated.lat, lng: validated.lng },
          todayCheckOutMapsUrl: locRecord.mapsUrl,
          todayCheckOutLocationData: locRecord,
          updatedAt: new Date().toISOString(),
        });
      }

      if (existing.recordKind === 'shift' && activeShiftPool.length > 1) {
        const siblingDocs: Array<Record<string, any>> = candidateSnaps
          .filter((s) => s.exists && s.id !== docId && s.data()?.date === attShiftDate && s.data()?.recordKind === 'shift')
          .map((s) => s.data()!);
        siblingDocs.push(updatedRecord);
        await syncMultiShiftCanonicalRollupInTx({
          tx,
          db,
          companyId: caller.companyId,
          employeeId: caller.employeeId,
          employeeName: empData.fullName || caller.employeeId,
          managerEmployeeId: normManagerId,
          joiningDate: empData.joiningDate,
          relievingDate: empData.relievingDate,
          shiftDate: attShiftDate,
          dayName: String(existing.dayName || ist.dayName),
          policyVersion: attPolicyVersion,
          settings,
          shiftDocs: siblingDocs,
          expectedShiftCount: activeShiftPool.length,
          nowIst: { dateStr: ist.dateStr, minutesSinceMidnight: ist.minutesSinceMidnight },
        });
      }

      appendAuditLogInTx(tx, db, {
        companyId: caller.companyId,
        actorEmployeeId: caller.employeeId,
        actorRole: caller.role,
        action: 'ATTENDANCE_CHECK_OUT',
        targetType: 'attendance',
        targetId: docId,
        ipAddress: getClientIp(req),
        before: {
          status: existing.status,
          checkIn: existing.checkIn,
          checkOut: null,
          workingMinutes: existing.workingMinutes || 0,
        },
        after: {
          status: updatedRecord.status,
          checkIn: updatedRecord.checkIn,
          checkOut: ist.timeFormatted,
          workingMinutes,
          overtimeMinutes: otResult.overtimeMinutes,
          locationType: locRecord.locationType,
        },
        details: { date: attShiftDate, status: updatedRecord.status, workingMinutes },
      });

      if (resolvedCheckout.isWeekend && !resolvedCheckout.isHoliday) {
        weeklyOffCheckoutInfo = {
          docId,
          dateStr: attShiftDate,
          employeeName: String(empData?.fullName || caller.employeeId),
          managerEmployeeId: normManagerId,
        };
      }

      return updatedRecord;
    });

    if (weeklyOffCheckoutInfo) {
      const info = weeklyOffCheckoutInfo as {
        docId: string;
        dateStr: string;
        employeeName: string;
        managerEmployeeId: string | null;
      };
      try {
        const approvers = await resolveApproverRecipients(db, caller.companyId, caller.employeeId, {
          managerEmployeeIdHint: info.managerEmployeeId,
        });
        await dispatchNotificationSafely(
          {
            eventType: 'COMP_OFF_APPROVAL_REQUIRED',
            companyId: caller.companyId,
            category: 'leave',
            title: 'Comp-Off Approval Required',
            message: `${info.employeeName} completed a weekly-off shift on ${info.dateStr}. Review for Comp-Off credit approval.`,
            entityType: 'attendance',
            entityId: info.docId,
            actionUrl: approvers.some((r) => r.role === 'manager') ? '/manager-approvals' : '/admin-approvals',
            idempotencyKey: `compoff_req:${caller.companyId}:${info.docId}`,
          },
          approvers,
          { db, excludeUid: caller.uid }
        );
      } catch (notifErr: any) {
        console.warn(`[notification] weekly-off comp-off dispatch skipped: ${String(notifErr?.message || 'unknown').slice(0, 120)}`);
      }
    }

    if (result && typeof result === 'object' && 'idempotentReplay' in result && result.idempotentReplay) {
      return sendJson(res, 200, { idempotentReplay: true, record: result.record });
    }

    return sendJson(res, 200, { record: result });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Punch failed.',
      ...(err?.code ? { code: err.code } : {}),
    });
  }
}
