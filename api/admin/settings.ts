import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  appendAuditLogInTx,
  getAdminDb,
  getClientIp,
  requireVerifiedCaller,
  sendJson,
} from '../_lib/firebaseAdmin.js';

const HHMM_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const VALID_HOLIDAY_TYPES = new Set(['National', 'Regional', 'Company']);

function parseHhMmToMinutes(val: string): number | null {
  const m = val.match(HHMM_REGEX);
  if (!m) return null;
  return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }

  let caller;
  try {
    caller = await requireVerifiedCaller(req, ['admin']);
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 401, {
      error: err?.message || 'Forbidden: Company Admin access required.',
    });
  }

  const body = (req.body || {}) as Record<string, any>;
  if (body.companyId && String(body.companyId).trim() !== caller.companyId) {
    return sendJson(res, 403, { error: 'Forbidden: cross-company settings update denied.' });
  }

  const payload = (body.settings && typeof body.settings === 'object' ? body.settings : body) as Record<
    string,
    any
  >;

  const shiftStart = String(payload.shiftStart ?? '').trim();
  const shiftEnd = String(payload.shiftEnd ?? '').trim();
  const startMins = parseHhMmToMinutes(shiftStart);
  const endMins = parseHhMmToMinutes(shiftEnd);
  if (startMins === null || endMins === null) {
    return sendJson(res, 400, { error: 'Valid shiftStart and shiftEnd in HH:MM (24h) format are required.' });
  }
  if (endMins <= startMins) {
    return sendJson(res, 400, { error: 'shiftEnd must be later than shiftStart.' });
  }

  const rawGrace = Number(payload.gracePeriodMinutes);
  if (!Number.isFinite(rawGrace) || rawGrace < 0 || rawGrace > 180) {
    return sendJson(res, 400, { error: 'gracePeriodMinutes must be between 0 and 180.' });
  }
  const gracePeriodMinutes = Math.round(rawGrace);
  const graceCutoffMinutes = startMins + gracePeriodMinutes;

  const rawRadius = Number(payload.geofenceRadiusMeters);
  if (!Number.isFinite(rawRadius) || rawRadius < 50 || rawRadius > 50000) {
    return sendJson(res, 400, { error: 'geofenceRadiusMeters must be between 50 and 50,000 meters.' });
  }
  const geofenceRadiusMeters = Math.round(rawRadius);

  if (typeof payload.autoCheckout !== 'boolean') {
    return sendJson(res, 400, { error: 'autoCheckout must be a boolean.' });
  }
  const autoCheckout = payload.autoCheckout;

  let weeklyOffDays: number[] | undefined;
  if (payload.weeklyOffDays !== undefined) {
    if (!Array.isArray(payload.weeklyOffDays)) {
      return sendJson(res, 400, { error: 'weeklyOffDays must be an array of weekday numbers (0–6).' });
    }
    const dedup = new Set<number>();
    for (const d of payload.weeklyOffDays) {
      const n = Number(d);
      if (!Number.isInteger(n) || n < 0 || n > 6) {
        return sendJson(res, 400, { error: `Invalid weekday "${String(d)}" in weeklyOffDays; expected 0–6.` });
      }
      dedup.add(n);
    }
    weeklyOffDays = Array.from(dedup).sort((a, b) => a - b);
  }

  let holidays: Array<{ date: string; name: string; type: 'National' | 'Regional' | 'Company' }> | undefined;
  if (payload.holidays !== undefined) {
    if (!Array.isArray(payload.holidays) || payload.holidays.length > 100) {
      return sendJson(res, 400, { error: 'holidays must be an array of at most 100 valid entries.' });
    }
    const seenDates = new Set<string>();
    const cleanHolidays: Array<{ date: string; name: string; type: 'National' | 'Regional' | 'Company' }> = [];
    for (const h of payload.holidays) {
      const date = String(h?.date || '').trim();
      const name = String(h?.name || '').trim().slice(0, 120);
      const rawType = String(h?.type || 'Company').trim();
      if (!ISO_DATE_REGEX.test(date) || !name) {
        return sendJson(res, 400, { error: 'Each holiday must contain a valid YYYY-MM-DD date and non-empty name.' });
      }
      if (!VALID_HOLIDAY_TYPES.has(rawType)) {
        return sendJson(res, 400, { error: `Invalid holiday type "${rawType}".` });
      }
      if (!seenDates.has(date)) {
        seenDates.add(date);
        cleanHolidays.push({
          date,
          name,
          type: rawType as 'National' | 'Regional' | 'Company',
        });
      }
    }
    cleanHolidays.sort((a, b) => a.date.localeCompare(b.date));
    holidays = cleanHolidays;
  }

  let officeCoordinatesUpdate: { officeLatitude: number; officeLongitude: number } | null = null;
  if (payload.officeLatitude !== undefined || payload.officeLongitude !== undefined) {
    const lat = Number(payload.officeLatitude);
    const lng = Number(payload.officeLongitude);
    if (
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      lat < -90 ||
      lat > 90 ||
      lng < -180 ||
      lng > 180 ||
      (lat === 0 && lng === 0)
    ) {
      return sendJson(res, 400, { error: 'Invalid officeLatitude / officeLongitude coordinates.' });
    }
    officeCoordinatesUpdate = { officeLatitude: lat, officeLongitude: lng };
  }

  const nowIso = new Date().toISOString();
  const nextSettings: Record<string, any> = {
    companyId: caller.companyId,
    shiftStart,
    shiftEnd,
    gracePeriodMinutes,
    graceCutoffMinutes,
    geofenceRadiusMeters,
    autoCheckout,
    ...(weeklyOffDays !== undefined ? { weeklyOffDays } : {}),
    ...(holidays !== undefined ? { holidays } : {}),
    ...(officeCoordinatesUpdate || {}),
    updatedBy: caller.employeeId,
    updatedAt: nowIso,
  };

  const db = getAdminDb();
  const settingsRef = db.doc(`companies/${caller.companyId}/settings/attendance`);

  try {
    await db.runTransaction(async (tx) => {
      const prevSnap = await tx.get(settingsRef);
      const prevData = prevSnap.exists ? prevSnap.data() || {} : {};
      tx.set(settingsRef, nextSettings, { merge: true });
      appendAuditLogInTx(tx, db, {
        companyId: caller.companyId,
        actorEmployeeId: caller.employeeId,
        actorRole: caller.role,
        action: 'ATTENDANCE_SETTINGS_UPDATED',
        targetType: 'settings',
        targetId: 'attendance',
        ipAddress: getClientIp(req),
        before: prevSnap.exists
          ? {
              shiftStart: prevData.shiftStart ?? null,
              shiftEnd: prevData.shiftEnd ?? null,
              gracePeriodMinutes: prevData.gracePeriodMinutes ?? null,
              graceCutoffMinutes: prevData.graceCutoffMinutes ?? null,
              geofenceRadiusMeters: prevData.geofenceRadiusMeters ?? null,
              autoCheckout: prevData.autoCheckout ?? null,
              weeklyOffDays: prevData.weeklyOffDays ?? null,
              holidaysCount: Array.isArray(prevData.holidays) ? prevData.holidays.length : null,
            }
          : null,
        after: {
          shiftStart,
          shiftEnd,
          gracePeriodMinutes,
          graceCutoffMinutes,
          geofenceRadiusMeters,
          autoCheckout,
          ...(weeklyOffDays !== undefined ? { weeklyOffDays } : {}),
          ...(holidays !== undefined ? { holidaysCount: holidays.length } : {}),
        },
        details: {
          previousShiftStart: prevData.shiftStart ?? null,
          previousShiftEnd: prevData.shiftEnd ?? null,
          previousGraceCutoffMinutes: prevData.graceCutoffMinutes ?? null,
          previousGeofenceRadiusMeters: prevData.geofenceRadiusMeters ?? null,
          shiftStart,
          shiftEnd,
          gracePeriodMinutes,
          graceCutoffMinutes,
          geofenceRadiusMeters,
          autoCheckout,
          weeklyOffDaysCount: weeklyOffDays?.length ?? null,
          holidaysCount: holidays?.length ?? null,
        },
      });
    });

    return sendJson(res, 200, {
      success: true,
      settings: nextSettings,
    });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Unable to save attendance settings.',
    });
  }
}
