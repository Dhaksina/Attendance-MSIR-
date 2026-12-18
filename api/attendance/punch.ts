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

const DEFAULT_OFFICE = {
  latitude: 12.9516,
  longitude: 80.141,
  permittedRadiusMeters: 2000,
  maxGpsAccuracyMeters: 2000,
  address: 'Science & Industrial Resources, Chromepet, Tambaram, Tamil Nadu 600044',
};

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
}

export interface ValidatedPunchPolicyResult {
  lat: number;
  lng: number;
  accuracy: number;
  locationType: 'Office' | 'Client On-Site' | 'Field Work' | 'Work From Home';
  distance: number;
  maxRadius: number;
  isWithin: boolean;
  isFieldAuthorized: boolean;
  source: 'GPS (High Accuracy)' | 'Browser Geolocation';
}

export function validatePunchPolicyAndLocation(
  input: PunchLocationValidationInput
): ValidatedPunchPolicyResult {
  const { location, empData, settings = {} } = input;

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

  const maxAccuracy = Number(settings.maxGpsAccuracyMeters ?? DEFAULT_OFFICE.maxGpsAccuracyMeters);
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
  const locationType = rawType as ValidatedPunchPolicyResult['locationType'];
  const isFieldWorkCategory = locationType !== 'Office';

  // Policy: Client On-Site / Field Work / WFH requires explicit geofence exemption or fieldWorkAuthorized flag
  // (or company-level policy flag settings.allowRestrictedFieldWork === true)
  const isFieldAuthorized =
    empData.geofenceEnabled === false ||
    empData.fieldWorkAuthorized === true ||
    settings.allowRestrictedFieldWork === true;

  if (isFieldWorkCategory && !isFieldAuthorized) {
    const err: any = new Error(
      `Unauthorized work category "${locationType}". Geofence-restricted employees must punch within office HQ or request Admin field-work authorization.`
    );
    err.statusCode = 403;
    throw err;
  }

  const officeLat = Number(settings.officeLatitude ?? DEFAULT_OFFICE.latitude);
  const officeLng = Number(settings.officeLongitude ?? DEFAULT_OFFICE.longitude);
  const maxRadius = Number(settings.geofenceRadiusMeters ?? DEFAULT_OFFICE.permittedRadiusMeters);
  const distance = haversineMeters(lat, lng, officeLat, officeLng);
  const isWithin = distance <= maxRadius;

  if (!isWithin && !isFieldAuthorized) {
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

  const { action, location } = (req.body || {}) as {
    action?: 'check-in' | 'check-out';
    location?: {
      latitude?: number;
      longitude?: number;
      accuracy?: number;
      address?: string;
      city?: string;
      locationType?: 'Office' | 'Client On-Site' | 'Field Work' | 'Work From Home';
      siteName?: string;
      notes?: string;
      source?: string;
    };
  };

  if (action !== 'check-in' && action !== 'check-out') {
    return sendJson(res, 400, { error: 'Action must be check-in or check-out.' });
  }

  const lat = Number(location?.latitude);
  const lng = Number(location?.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) {
    return sendJson(res, 400, { error: 'Valid GPS coordinates are required to mark attendance.' });
  }

  const db = getAdminDb();
  const settingsRef = db.doc(`companies/${caller.companyId}/settings/attendance`);
  const preSettingsSnap = await settingsRef.get();
  const companyTz = String(preSettingsSnap.data()?.timezone || 'Asia/Kolkata').trim() || 'Asia/Kolkata';
  const ist = getCompanyNowParts(companyTz);
  const docId = `${caller.employeeId}_${ist.dateStr}`;
  const attRef = db.doc(`companies/${caller.companyId}/attendance/${docId}`);
  const empRef = db.doc(`companies/${caller.companyId}/employees/${caller.employeeId}`);

  try {
    let weeklyOffCheckoutInfo: { dateStr: string; employeeName: string; managerEmployeeId: string | null } | null = null;
    const result = await db.runTransaction(async (tx) => {
      const [attSnap, empSnap, settingsSnap, approvedLeavesSnap] = await Promise.all([
        tx.get(attRef),
        tx.get(empRef),
        tx.get(settingsRef),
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
      const goLiveDate = String(settings.attendanceGoLiveDate || '').trim();
      if (goLiveDate && /^\d{4}-\d{2}-\d{2}$/.test(goLiveDate) && ist.dateStr < goLiveDate) {
        const err: any = new Error(
          `Cannot mark attendance on ${ist.dateStr} prior to company Attendance Go-Live Date (${goLiveDate}).`
        );
        err.statusCode = 400;
        throw err;
      }
      const cutoffMinutes = Number(settings.graceCutoffMinutes ?? 9 * 60 + 10);

      const validated = validatePunchPolicyAndLocation({ location, empData, settings });

      const locRecord = {
        latitude: validated.lat,
        longitude: validated.lng,
        accuracy: validated.accuracy,
        address: (location?.address || DEFAULT_OFFICE.address).slice(0, 240),
        city: (location?.city || 'Chennai').slice(0, 80),
        locationType: validated.locationType,
        ...(location?.siteName ? { siteName: String(location.siteName).slice(0, 120) } : {}),
        ...(location?.notes ? { notes: String(location.notes).slice(0, 240) } : {}),
        source: validated.source,
        timestamp: ist.timeFormatted,
        mapsUrl: `https://www.google.com/maps?q=${validated.lat},${validated.lng}`,
        isWithinGeofence: validated.isWithin,
        policyCompliant: validated.isWithin || validated.isFieldAuthorized,
        geofenceDistance: validated.distance,
        permittedRadius: validated.maxRadius,
      };

      const normManagerId = normalizeOptionalEmployeeId(empData.managerEmployeeId);

      if (action === 'check-in') {
        if (attSnap.exists && attSnap.data()?.checkIn) {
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
            const f = String(l.fromDate || '').trim();
            const t = String(l.toDate || f).trim();
            return Boolean(f && ist.dateStr >= f && ist.dateStr <= t);
          });
        if (blockingFullLeave) {
          const err: any = new Error(
            `Cannot check in on ${ist.dateStr}: mutually exclusive with Approved full-day leave (${blockingFullLeave.leaveType}).`
          );
          err.statusCode = 409;
          throw err;
        }

        const formatCutoffLabel = (mins: number): string => {
          const clamped = ((Math.round(mins) % 1440) + 1440) % 1440;
          const h24 = Math.floor(clamped / 60);
          const m = clamped % 60;
          const ampm = h24 >= 12 ? 'PM' : 'AM';
          const h12 = h24 % 12 || 12;
          return `${String(h12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${ampm}`;
        };
        const punchStatus = ist.minutesSinceMidnight > cutoffMinutes ? 'Half Day Leave' : 'Present';
        const record = {
          id: docId,
          companyId: caller.companyId,
          employeeId: caller.employeeId,
          employeeName: empData.fullName || caller.employeeId,
          managerEmployeeId: normManagerId,
          date: ist.dateStr,
          dayName: ist.dayName,
          checkIn: ist.timeFormatted,
          checkInTimestampMs: ist.nowMs,
          checkOut: null,
          checkOutTimestampMs: null,
          workingHours: 'In Progress',
          workingMinutes: 0,
          breakDuration: '-',
          status: punchStatus,
          location: locRecord.address,
          locationData: locRecord,
          mapsUrl: locRecord.mapsUrl,
          note:
            punchStatus === 'Half Day Leave'
              ? `Late Check-In at ${ist.timeFormatted} (after ${formatCutoffLabel(cutoffMinutes)} cutoff)`
              : `On-Time Check-In at ${ist.timeFormatted}`,
        };

        tx.set(attRef, record);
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
          },
          details: { date: ist.dateStr, status: punchStatus, locationType: locRecord.locationType },
        });

        return record;
      }

      // Check-out flow
      if (!attSnap.exists || !attSnap.data()?.checkIn) {
        const err: any = new Error('Cannot check out before checking in today.');
        err.statusCode = 400;
        throw err;
      }
      const existing = attSnap.data()!;
      if (existing.checkOut) {
        const err: any = new Error(`Check-out already completed today at ${existing.checkOut}.`);
        err.statusCode = 409;
        throw err;
      }

      const startMs = Number(existing.checkInTimestampMs || ist.nowMs);
      const workingMinutes = Math.max(0, Math.round((ist.nowMs - startMs) / 60000));
      const hrs = Math.floor(workingMinutes / 60);
      const mins = workingMinutes % 60;
      const workingHours = `${hrs}h ${mins}m`;

      const updatedRecord: Record<string, any> = {
        ...existing,
        managerEmployeeId: normManagerId,
        checkOut: ist.timeFormatted,
        checkOutTimestampMs: ist.nowMs,
        workingMinutes,
        workingHours,
        checkOutLocation: locRecord.address,
        checkOutLocationData: locRecord,
        checkOutMapsUrl: locRecord.mapsUrl,
      };

      tx.set(attRef, updatedRecord);
      tx.update(empRef, {
        todayCheckOut: ist.timeFormatted,
        todayCheckOutLocation: locRecord.address,
        todayCheckOutLocationType: locRecord.locationType,
        todayCheckOutCoordinates: { lat: validated.lat, lng: validated.lng },
        todayCheckOutMapsUrl: locRecord.mapsUrl,
        todayCheckOutLocationData: locRecord,
        updatedAt: new Date().toISOString(),
      });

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
          locationType: locRecord.locationType,
        },
        details: { date: ist.dateStr, status: updatedRecord.status, workingMinutes },
      });

      const weeklyOffDays: number[] = Array.isArray(settings.weeklyOffDays)
        ? settings.weeklyOffDays.filter((n: any) => Number.isInteger(n) && n >= 0 && n <= 6)
        : [0, 6];
      const holidaySet = new Set<string>(
        Array.isArray(settings.holidays)
          ? settings.holidays
              .map((h: any) => (typeof h === 'string' ? h.trim() : String(h?.date || '').trim()))
              .filter(Boolean)
          : []
      );
      const [yy, mm, dd] = ist.dateStr.split('-').map(Number);
      const dow = new Date(Date.UTC(yy, mm - 1, dd)).getUTCDay();
      if (weeklyOffDays.includes(dow) && !holidaySet.has(ist.dateStr)) {
        weeklyOffCheckoutInfo = {
          dateStr: ist.dateStr,
          employeeName: String(empData?.fullName || caller.employeeId),
          managerEmployeeId: normManagerId,
        };
      }

      return updatedRecord;
    });

    if (weeklyOffCheckoutInfo) {
      const info = weeklyOffCheckoutInfo as { dateStr: string; employeeName: string; managerEmployeeId: string | null };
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
            entityId: docId,
            actionUrl: approvers.some((r) => r.role === 'manager') ? '/manager-approvals' : '/admin-approvals',
            idempotencyKey: `compoff_req:${caller.companyId}:${docId}`,
          },
          approvers,
          { db, excludeUid: caller.uid }
        );
      } catch (notifErr: any) {
        console.warn(`[notification] weekly-off comp-off dispatch skipped: ${String(notifErr?.message || 'unknown').slice(0, 120)}`);
      }
    }

    return sendJson(res, 200, { record: result });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, { error: err?.message || 'Punch failed.' });
  }
}
