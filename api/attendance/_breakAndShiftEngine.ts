import crypto from 'node:crypto';
import { Firestore, Transaction } from 'firebase-admin/firestore';
import type {
  AttendanceBreakEvent,
  AttendancePolicyVersionConfig,
  AttendanceShiftDefinition,
  LocationType,
} from '../../src/types/index.js';
import {
  computeBreakDeductionMinutes,
  resolveDailyAttendanceStatus,
  resolveMultiShiftDailyAttendance,
} from '../../src/utils/attendanceStatusEngine.js';
import { resolveAuthorizedLocationPolicy } from '../admin/_attendanceFoundation.js';
import { appendAuditLogInTx, getCompanyNowParts } from '../_lib/firebaseAdmin.js';

export const IDEMPOTENCY_KEY_REGEX = /^[A-Za-z0-9_-]{8,64}$/;
const VALID_LOCATION_TYPES = new Set<LocationType>([
  'Office',
  'Client On-Site',
  'Field Work',
  'Work From Home',
]);

function normalizeCoord(n: number): number {
  const r = Number(n.toFixed(6));
  return Object.is(r, -0) ? 0 : r;
}

function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(obj[k])}`).join(',')}}`;
}

function haversineDistanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export interface NormalizedBreakLocation {
  lat: number;
  lng: number;
  accuracyMeters: number;
  locationType: LocationType;
}

export function validateAndAuthorizeBreakLocation(params: {
  rawLocation: unknown;
  empData: Record<string, any>;
  settings: Record<string, any>;
  policyVersion: AttendancePolicyVersionConfig | null;
  shift?: AttendanceShiftDefinition;
}): NormalizedBreakLocation | null {
  const { rawLocation, empData, settings, policyVersion, shift } = params;
  const requireLocationOnBreak = Boolean(shift?.breakPolicy?.requireLocationOnBreak);
  const isLocationRequired = requireLocationOnBreak && empData.geofenceEnabled !== false;

  if (rawLocation === undefined || rawLocation === null) {
    if (isLocationRequired) {
      const err: any = new Error('Location is required for break punches under current policy.');
      err.statusCode = 400;
      err.code = 'MISSING_REQUIRED_LOCATION';
      throw err;
    }
    return null;
  }

  if (typeof rawLocation !== 'object' || Array.isArray(rawLocation)) {
    const err: any = new Error('Location must be a plain object.');
    err.statusCode = 400;
    err.code = 'INVALID_BREAK_LOCATION';
    throw err;
  }

  const locObj = rawLocation as Record<string, unknown>;
  const rawLat = locObj.lat ?? locObj.latitude;
  const rawLng = locObj.lng ?? locObj.longitude;
  const rawAcc = locObj.accuracy ?? locObj.accuracyMeters;
  const rawLocType = locObj.locationType;

  if (
    typeof rawLat !== 'number' ||
    !Number.isFinite(rawLat) ||
    rawLat < -90 ||
    rawLat > 90 ||
    typeof rawLng !== 'number' ||
    !Number.isFinite(rawLng) ||
    rawLng < -180 ||
    rawLng > 180 ||
    (rawLat === 0 && rawLng === 0)
  ) {
    const err: any = new Error('Valid latitude (-90..90) and longitude (-180..180) are required.');
    err.statusCode = 400;
    err.code = 'INVALID_BREAK_LOCATION';
    throw err;
  }

  const maxAcc = Math.min(
    5000,
    Math.max(
      10,
      Number(
        policyVersion?.geofencePolicy?.maxGpsAccuracyMeters ?? settings.maxGpsAccuracyMeters ?? 2000
      )
    )
  );
  if (typeof rawAcc !== 'number' || !Number.isFinite(rawAcc) || rawAcc < 1 || rawAcc > maxAcc) {
    const err: any = new Error(`GPS accuracy must be between 1 and ${maxAcc} meters.`);
    err.statusCode = 400;
    err.code = 'INVALID_BREAK_LOCATION';
    throw err;
  }

  if (typeof rawLocType !== 'string' || !VALID_LOCATION_TYPES.has(rawLocType as LocationType)) {
    const err: any = new Error('Valid locationType is required.');
    err.statusCode = 400;
    err.code = 'INVALID_BREAK_LOCATION';
    throw err;
  }

  const authPolicy = resolveAuthorizedLocationPolicy({
    policy: {
      geofencePolicy: policyVersion?.geofencePolicy ?? {
        officeLatitude: Number(settings.officeLatitude ?? 0),
        officeLongitude: Number(settings.officeLongitude ?? 0),
        officeAddress: String(settings.officeAddress ?? ''),
        geofenceRadiusMeters: Number(settings.geofenceRadiusMeters ?? 2000),
        maxGpsAccuracyMeters: Number(settings.maxGpsAccuracyMeters ?? 2000),
        enforceOfficeGeofence: settings.enforceOfficeGeofence !== false,
        allowRestrictedFieldWork: Boolean(settings.allowRestrictedFieldWork),
        defaultAllowedLocationModes: Array.isArray(settings.defaultAllowedLocationModes)
          ? settings.defaultAllowedLocationModes
          : ['Office'],
      },
    },
    shift,
    empData,
  });

  const locType = rawLocType as LocationType;
  if (!authPolicy.allowedLocationModes.has(locType)) {
    const err: any = new Error(`Location mode "${locType}" is not authorized for this employee/shift.`);
    err.statusCode = 403;
    err.code = 'UNAUTHORIZED_LOCATION_TYPE';
    throw err;
  }

  if (locType === 'Office' && authPolicy.officeGeofenceEnforced) {
    const gp = policyVersion?.geofencePolicy;
    const officeLat = Number(gp?.officeLatitude ?? settings.officeLatitude);
    const officeLng = Number(gp?.officeLongitude ?? settings.officeLongitude);
    const radius = Math.max(
      50,
      Number(gp?.geofenceRadiusMeters ?? settings.geofenceRadiusMeters ?? 2000)
    );
    if (!Number.isFinite(officeLat) || !Number.isFinite(officeLng)) {
      const err: any = new Error('Office geofence coordinates are not configured.');
      err.statusCode = 400;
      err.code = 'INVALID_BREAK_LOCATION';
      throw err;
    }
    const dist = haversineDistanceMeters(rawLat, rawLng, officeLat, officeLng);
    if (dist > radius) {
      const err: any = new Error(
        `Outside office geofence (${Math.round(dist)}m > ${radius}m allowed).`
      );
      err.statusCode = 403;
      err.code = 'OUTSIDE_GEOFENCE';
      throw err;
    }
  }

  return {
    lat: normalizeCoord(rawLat),
    lng: normalizeCoord(rawLng),
    accuracyMeters: Math.round(rawAcc),
    locationType: locType,
  };
}

export function computeBreakPayloadFingerprint(params: {
  action: 'break_start' | 'break_end';
  eventTimestampMs: number | null;
  date: string;
  location: NormalizedBreakLocation | null;
  shiftId: string;
}): string {
  const canonicalPayload = {
    action: params.action,
    ...(params.action === 'break_start'
      ? { breakOutAtMs: params.eventTimestampMs }
      : { breakInAtMs: params.eventTimestampMs }),
    date: params.date,
    fingerprintVersion: 'v1',
    location: params.location,
    shiftId: params.shiftId,
  };
  const hex = crypto
    .createHash('sha256')
    .update(canonicalJsonStringify(canonicalPayload))
    .digest('hex');
  return `v1:${hex}`;
}

export async function processBreakPunchInTx(params: {
  tx: Transaction;
  db: Firestore;
  attRef: FirebaseFirestore.DocumentReference;
  companyId: string;
  employeeId: string;
  actorRole: string;
  ipAddress: string;
  action: 'break_start' | 'break_end';
  idempotencyKey: string;
  shift?: AttendanceShiftDefinition;
  normalizedLocation: NormalizedBreakLocation | null;
  eventTimestampMs: number;
  fingerprintEventMs?: number | null;
  timeZone: string;
}): Promise<{
  statusCode: number;
  body: Record<string, any>;
}> {
  const {
    tx,
    db,
    attRef,
    companyId,
    employeeId,
    actorRole,
    ipAddress,
    action,
    idempotencyKey,
    shift,
    normalizedLocation,
    eventTimestampMs,
    fingerprintEventMs,
    timeZone,
  } = params;
  // Security: derive paid/unpaid strictly from server-side shift breakPolicy (never trust client isPaidBreak)
  const serverIsPaid = shift?.breakPolicy?.mode !== 'punch_tracked';

  const idemRef = attRef.collection('break_requests').doc(idempotencyKey);
  const [attSnap, idemSnap] = await Promise.all([tx.get(attRef), tx.get(idemRef)]);

  if (!shift) {
    const err: any = new Error('No active shift policy found for break tracking.');
    err.statusCode = 400;
    err.code = 'SHIFT_POLICY_NOT_FOUND';
    throw err;
  }

  if (!attSnap.exists || !attSnap.data()?.checkIn) {
    const err: any = new Error('Open shift check-in is required before recording a break.');
    err.statusCode = 409;
    err.code = 'NO_OPEN_SHIFT';
    throw err;
  }

  const attData = attSnap.data()!;
  const resolvedShiftDate = String(attData.date || '');
  const resolvedShiftId = String(attData.shiftId || shift.shiftId || 'DEFAULT');

  const payloadFingerprint = computeBreakPayloadFingerprint({
    action,
    eventTimestampMs: fingerprintEventMs !== undefined ? fingerprintEventMs : eventTimestampMs,
    date: resolvedShiftDate,
    location: normalizedLocation,
    shiftId: resolvedShiftId,
  });

  if (idemSnap.exists) {
    const existingIdem = idemSnap.data()!;
    if (
      existingIdem.action !== action ||
      existingIdem.shiftId !== resolvedShiftId ||
      existingIdem.fingerprintVersion !== 'v1' ||
      existingIdem.payloadFingerprint !== payloadFingerprint
    ) {
      const err: any = new Error('Idempotency key reused with a different request payload.');
      err.statusCode = 409;
      err.code = 'IDEMPOTENCY_KEY_PAYLOAD_MISMATCH';
      throw err;
    }
    return { statusCode: 200, body: existingIdem.responseSnapshot };
  }

  if (attData.checkOut) {
    const err: any = new Error('Cannot record a break after shift check-out.');
    err.statusCode = 409;
    err.code = 'SHIFT_ALREADY_CLOSED';
    throw err;
  }

  if (shift.breakPolicy?.mode !== 'punch_tracked') {
    const err: any = new Error(
      `Break punches are not enabled for shift "${resolvedShiftId}" (mode: ${shift.breakPolicy?.mode || 'none'}).`
    );
    err.statusCode = 400;
    err.code = 'BREAK_TRACKING_DISABLED';
    throw err;
  }

  const checkInTimestampMs = Number(attData.checkInTimestampMs || eventTimestampMs);
  const maxDurMin = Math.min(960, Number(shift.maxShiftDurationMinutes || 960));
  const maxShiftEndUtcMs = checkInTimestampMs + maxDurMin * 60_000;

  if (eventTimestampMs < checkInTimestampMs || eventTimestampMs > maxShiftEndUtcMs) {
    const err: any = new Error('Break timestamp falls outside valid shift bounds.');
    err.statusCode = 400;
    err.code = 'BREAK_OUTSIDE_SHIFT_BOUNDS';
    throw err;
  }

  const breaks: AttendanceBreakEvent[] = Array.isArray(attData.breaks) ? [...attData.breaks] : [];
  const nextBreakSeq = Number(attData.nextBreakSeq ?? 1);
  const activeBreakId: string | null = attData.activeBreakId ?? null;
  const nowParts = getCompanyNowParts(timeZone, eventTimestampMs);

  let affectedBreak: AttendanceBreakEvent;
  let updatedActiveBreakId: string | null = activeBreakId;
  let updatedNextBreakSeq = nextBreakSeq;

  if (action === 'break_start') {
    if (activeBreakId !== null) {
      const err: any = new Error(`Break "${activeBreakId}" is already open.`);
      err.statusCode = 409;
      err.code = 'BREAK_ALREADY_OPEN';
      throw err;
    }
    const maxBreaks = shift.breakPolicy?.maxBreaksPerShift;
    if (typeof maxBreaks === 'number' && maxBreaks > 0 && breaks.length >= maxBreaks) {
      const err: any = new Error(`Maximum ${maxBreaks} break(s) reached for this shift.`);
      err.statusCode = 409;
      err.code = 'MAX_BREAKS_EXCEEDED';
      throw err;
    }
    const lastBreak = breaks[breaks.length - 1];
    if (lastBreak && lastBreak.breakInAtMs && eventTimestampMs < lastBreak.breakInAtMs) {
      const err: any = new Error('Break start cannot precede the end of the previous break.');
      err.statusCode = 400;
      err.code = 'INVALID_BREAK_CHRONOLOGY';
      throw err;
    }

    const breakId = `BRK_${nextBreakSeq}`;
    affectedBreak = {
      breakId,
      seq: nextBreakSeq,
      breakOutAtMs: eventTimestampMs,
      breakOutTime: nowParts.timeFormatted,
      breakInAtMs: null,
      breakInTime: null,
      durationMinutes: 0,
      isPaid: serverIsPaid,
      startLocation: normalizedLocation
        ? {
            latitude: normalizedLocation.lat,
            longitude: normalizedLocation.lng,
            accuracy: normalizedLocation.accuracyMeters,
            address: normalizedLocation.locationType,
            locationType: normalizedLocation.locationType,
            source: 'GPS (High Accuracy)',
            timestamp: nowParts.timeFormatted,
            mapsUrl: `https://www.google.com/maps?q=${normalizedLocation.lat},${normalizedLocation.lng}`,
          }
        : null,
      endLocation: null,
    };
    breaks.push(affectedBreak);
    updatedActiveBreakId = breakId;
    updatedNextBreakSeq = nextBreakSeq + 1;
  } else {
    if (!activeBreakId) {
      const err: any = new Error('No open break found to end.');
      err.statusCode = 409;
      err.code = 'NO_OPEN_BREAK';
      throw err;
    }
    const idx = breaks.findIndex((b) => b.breakId === activeBreakId);
    if (idx < 0) {
      const err: any = new Error('Active break record is inconsistent.');
      err.statusCode = 409;
      err.code = 'NO_OPEN_BREAK';
      throw err;
    }
    const openBreak = breaks[idx];
    if (eventTimestampMs < openBreak.breakOutAtMs) {
      const err: any = new Error('Break end timestamp cannot precede break start timestamp.');
      err.statusCode = 400;
      err.code = 'INVALID_BREAK_CHRONOLOGY';
      throw err;
    }
    const durMin = Math.max(0, Math.round((eventTimestampMs - openBreak.breakOutAtMs) / 60_000));
    affectedBreak = {
      ...openBreak,
      breakInAtMs: eventTimestampMs,
      breakInTime: nowParts.timeFormatted,
      durationMinutes: durMin,
      endLocation: normalizedLocation
        ? {
            latitude: normalizedLocation.lat,
            longitude: normalizedLocation.lng,
            accuracy: normalizedLocation.accuracyMeters,
            address: normalizedLocation.locationType,
            locationType: normalizedLocation.locationType,
            source: 'GPS (High Accuracy)',
            timestamp: nowParts.timeFormatted,
            mapsUrl: `https://www.google.com/maps?q=${normalizedLocation.lat},${normalizedLocation.lng}`,
          }
        : null,
    };
    breaks[idx] = affectedBreak;
    updatedActiveBreakId = null;
  }

  const totalBreakMinutes = breaks.reduce(
    (sum, b) => sum + (b.breakInAtMs !== null ? Math.max(0, Math.round(b.durationMinutes || 0)) : 0),
    0
  );
  const deductedBreakMinutes = computeBreakDeductionMinutes(
    Number(attData.grossWorkedMinutes || 0),
    breaks,
    shift.breakPolicy
  );

  tx.update(attRef, {
    breaks,
    activeBreakId: updatedActiveBreakId,
    nextBreakSeq: updatedNextBreakSeq,
    totalBreakMinutes,
    deductedBreakMinutes,
    breakDuration: totalBreakMinutes > 0 ? `${totalBreakMinutes}m` : '-',
    updatedAt: new Date().toISOString(),
  });

  const responseSnapshot = {
    ok: true,
    action,
    attendanceId: attRef.id,
    shiftId: resolvedShiftId,
    breakId: affectedBreak.breakId,
    breakEvent: affectedBreak,
    activeBreakId: updatedActiveBreakId,
    totalBreakMinutes,
  };

  tx.create(idemRef, {
    idempotencyKey,
    companyId,
    employeeId,
    action,
    shiftId: resolvedShiftId,
    fingerprintVersion: 'v1',
    payloadFingerprint,
    breakId: affectedBreak.breakId,
    responseSnapshot,
    createdAt: new Date().toISOString(),
  });

  appendAuditLogInTx(tx, db, {
    companyId,
    actorEmployeeId: employeeId,
    actorRole,
    action: action === 'break_start' ? 'ATTENDANCE_BREAK_START' : 'ATTENDANCE_BREAK_END',
    targetType: 'attendance',
    targetId: attRef.id,
    ipAddress,
    after: {
      breakId: affectedBreak.breakId,
      totalBreakMinutes,
      activeBreakId: updatedActiveBreakId,
    },
  });

  return { statusCode: 200, body: responseSnapshot };
}

export async function syncMultiShiftCanonicalRollupInTx(params: {
  tx: Transaction;
  db: Firestore;
  companyId: string;
  employeeId: string;
  employeeName: string;
  managerEmployeeId: string | null;
  joiningDate?: string;
  relievingDate?: string;
  shiftDate: string;
  dayName: string;
  policyVersion: AttendancePolicyVersionConfig | null;
  settings: Record<string, any>;
  shiftDocs: Array<Record<string, any>>;
  expectedShiftCount?: number;
  nowIst: { dateStr: string; minutesSinceMidnight: number };
  approvedHalfLeave?: Record<string, any> | null;
  leavePolicy?: any;
}): Promise<void> {
  const {
    tx,
    db,
    companyId,
    employeeId,
    employeeName,
    managerEmployeeId,
    joiningDate,
    relievingDate,
    shiftDate,
    dayName,
    policyVersion,
    settings,
    shiftDocs,
    expectedShiftCount,
    nowIst,
    approvedHalfLeave,
    leavePolicy,
  } = params;

  const totalExpected = Math.max(shiftDocs.length, expectedShiftCount || 0);
  if (totalExpected <= 1 || shiftDocs.length === 0) return;

  const rollupRef = db.doc(`companies/${companyId}/attendance/${employeeId}_${shiftDate}`);
  const shiftResults = shiftDocs.map((doc) =>
    resolveDailyAttendanceStatus({
      employee: { employeeId, joiningDate, relievingDate },
      dateStr: shiftDate,
      nowIst,
      policy: (policyVersion || settings) as any,
      attendanceRecord: doc as any,
    })
  );

  const shiftsThresholdsAllEnabled = Boolean(
    policyVersion?.shifts?.every((s) => s.workingHourThresholds?.enabled)
  );
  const agg = resolveMultiShiftDailyAttendance({
    shiftResults,
    dayWorkingHourThresholds: policyVersion?.dayWorkingHourThresholds ?? null,
    shiftsThresholdsAllEnabled,
    earlyDeparturePolicy: policyVersion?.earlyDeparturePolicy ?? null,
    ...(approvedHalfLeave ? { approvedHalfLeave: approvedHalfLeave as any } : {}),
    ...(leavePolicy ? { leavePolicy } : {}),
  });
  const allShiftsPresentInDocs = shiftDocs.length >= totalExpected;
  const isDayFinalized = agg.isDayFinalized && allShiftsPresentInDocs;

  const sortedByIn = [...shiftDocs]
    .filter((d) => d.checkIn)
    .sort((a, b) => Number(a.checkInTimestampMs || 0) - Number(b.checkInTimestampMs || 0));
  const sortedByOut = [...shiftDocs]
    .filter((d) => d.checkOut)
    .sort((a, b) => Number(b.checkOutTimestampMs || 0) - Number(a.checkOutTimestampMs || 0));

  const hasOpenShift = shiftDocs.some((d) => Boolean(d.checkIn) && !d.checkOut);
  const earliestCheckIn = sortedByIn[0]?.checkIn ? String(sortedByIn[0].checkIn) : null;
  const preserveCompletedCheckOut = (isDayFinalized || !hasOpenShift) && Boolean(sortedByOut[0]?.checkOut);
  const latestCheckOut = preserveCompletedCheckOut ? String(sortedByOut[0].checkOut) : null;
  const totalMinutes = shiftDocs.reduce((s, d) => s + Number(d.workingMinutes || 0), 0);
  const rollupStatus =
    isDayFinalized && approvedHalfLeave && agg.status === 'Absent'
      ? 'Half Day'
      : isDayFinalized
        ? agg.status
        : 'Incomplete';

  tx.set(rollupRef, {
    id: `${employeeId}_${shiftDate}`,
    companyId,
    employeeId,
    employeeName,
    managerEmployeeId,
    date: shiftDate,
    dayName,
    checkIn: earliestCheckIn,
    checkOut: latestCheckOut,
    checkInTimestampMs: sortedByIn[0]?.checkInTimestampMs ?? null,
    checkOutTimestampMs: preserveCompletedCheckOut ? sortedByOut[0]?.checkOutTimestampMs ?? null : null,
    workingMinutes: totalMinutes,
    workingHours: totalMinutes > 0 ? `${Math.floor(totalMinutes / 60)}h ${totalMinutes % 60}m` : '-',
    breakDuration: '-',
    status: rollupStatus,
    isIncomplete: !isDayFinalized,
    hasOpenShift,
    payableDays: isDayFinalized ? agg.payableDays : 0,
    lossOfPayDays: isDayFinalized ? agg.lossOfPayDays : 0,
    recordKind: 'multi_shift_rollup',
    sourceShiftDocIds: shiftDocs.map((d) => String(d.id)),
    updatedAt: new Date().toISOString(),
  });
}
