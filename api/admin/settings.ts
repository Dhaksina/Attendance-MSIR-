import type { VercelRequest, VercelResponse } from '@vercel/node';
import { handleAttendancePolicyRequest } from './_attendanceFoundation.js';
import { handleLeaveAdminOpsRequest } from './_leaveAdminOps.js';
import { handleLeavePolicyRequest } from './_leaveFoundation.js';
import { handleLeaveMigrationRequest } from './_leaveMigration.js';
import { handlePayrollExportRequest } from './_payrollExport.js';
import { runEffectiveToSortKeyBackfill } from './_shiftAssignments.js';
import {
  appendAuditLogInTx,
  getAdminDb,
  getClientIp,
  getCompanyNowParts,
  isValidIanaTimeZone,
  requireVerifiedCaller,
  sendJson,
} from '../_lib/firebaseAdmin.js';

const HHMM_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const VALID_HOLIDAY_TYPES = new Set(['National', 'Regional', 'Company']);
const INLINE_POLICY_VERSIONS_LIMIT = 100;

function isValidIsoCalendarDate(val: string): boolean {
  if (!ISO_DATE_REGEX.test(val)) return false;
  const [y, m, d] = val.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function parseHhMmToMinutes(val: string): number | null {
  const m = val.match(HHMM_REGEX);
  if (!m) return null;
  return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const op = String((req.query as Record<string, any>)?.op || '').trim();
  if (op === 'leave-policy') {
    return handleLeavePolicyRequest(req, res);
  }
  if (op === 'leave-migration') {
    return handleLeaveMigrationRequest(req, res);
  }
  if (op === 'leave-admin-ops') {
    return handleLeaveAdminOpsRequest(req, res);
  }
  if (op === 'payroll-export') {
    return handlePayrollExportRequest(req, res);
  }
  if (op === 'attendance-policy') {
    return handleAttendancePolicyRequest(req, res);
  }
  if (op === 'attendance-backfill') {
    if (req.method !== 'POST') {
      return sendJson(res, 405, { error: 'Method not allowed.' });
    }
    let backfillCaller;
    try {
      backfillCaller = await requireVerifiedCaller(req, ['admin']);
    } catch (err: any) {
      return sendJson(res, err?.statusCode || 401, {
        error: err?.message || 'Forbidden: Company Admin access required.',
      });
    }
    try {
      const outcome = await runEffectiveToSortKeyBackfill(
        getAdminDb(),
        backfillCaller.companyId,
        {
          employeeId: backfillCaller.employeeId,
          role: backfillCaller.role,
          ipAddress: getClientIp(req),
        },
        { batchSize: (req.body as Record<string, any>)?.batchSize }
      );
      return sendJson(res, 200, outcome);
    } catch (err: any) {
      return sendJson(res, err?.statusCode || 500, {
        error: err?.message || 'Failed to run shift assignment backfill.',
      });
    }
  }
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

  const rawDelay =
    payload.absenceProcessingDelayMinutes === undefined
      ? 30
      : Number(payload.absenceProcessingDelayMinutes);
  if (!Number.isFinite(rawDelay) || rawDelay < 0 || rawDelay > 240) {
    return sendJson(res, 400, { error: 'absenceProcessingDelayMinutes must be between 0 and 240.' });
  }
  const absenceProcessingDelayMinutes = Math.round(rawDelay);
  const absenceCutoffMinutes = Math.min(24 * 60 - 1, endMins + absenceProcessingDelayMinutes);

  const rawRadius = Number(payload.geofenceRadiusMeters);
  if (!Number.isFinite(rawRadius) || rawRadius < 50 || rawRadius > 50000) {
    return sendJson(res, 400, { error: 'geofenceRadiusMeters must be between 50 and 50,000 meters.' });
  }
  const geofenceRadiusMeters = Math.round(rawRadius);

  if (typeof payload.autoCheckout !== 'boolean') {
    return sendJson(res, 400, { error: 'autoCheckout must be a boolean.' });
  }
  const autoCheckout = payload.autoCheckout;

  let attendanceGoLiveDate: string | null | undefined;
  if (payload.attendanceGoLiveDate !== undefined) {
    if (payload.attendanceGoLiveDate === null || String(payload.attendanceGoLiveDate).trim() === '') {
      attendanceGoLiveDate = null;
    } else {
      const goLive = String(payload.attendanceGoLiveDate).trim();
      if (!isValidIsoCalendarDate(goLive)) {
        return sendJson(res, 400, { error: 'attendanceGoLiveDate must be a valid YYYY-MM-DD date.' });
      }
      attendanceGoLiveDate = goLive;
    }
  }

  let attendanceCycleStartDay: number | undefined;
  if (payload.attendanceCycleStartDay !== undefined) {
    const rawCycleDay = Number(payload.attendanceCycleStartDay);
    if (!Number.isInteger(rawCycleDay) || rawCycleDay < 1 || rawCycleDay > 31) {
      return sendJson(res, 400, { error: 'attendanceCycleStartDay must be an integer between 1 and 31.' });
    }
    attendanceCycleStartDay = rawCycleDay;
  }

  let timezone: string | undefined;
  if (payload.timezone !== undefined) {
    const tz = String(payload.timezone || '').trim();
    if (!isValidIanaTimeZone(tz)) {
      return sendJson(res, 400, { error: `Invalid IANA timezone "${tz}".` });
    }
    timezone = tz;
  }

  let effectiveFromInput: string | undefined;
  if (payload.effectiveFrom !== undefined && String(payload.effectiveFrom).trim() !== '') {
    const eff = String(payload.effectiveFrom).trim();
    if (!isValidIsoCalendarDate(eff)) {
      return sendJson(res, 400, { error: 'effectiveFrom must be a valid YYYY-MM-DD date.' });
    }
    effectiveFromInput = eff;
  }

  const confirmRetroactive = payload.confirmRetroactive === true;
  const changeReason = String(payload.changeReason ?? '').trim().slice(0, 300);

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
  const db = getAdminDb();
  const settingsRef = db.doc(`companies/${caller.companyId}/settings/attendance`);

  try {
    let savedSettings: Record<string, any> = {};
    await db.runTransaction(async (tx) => {
      const prevSnap = await tx.get(settingsRef);
      const prevData = prevSnap.exists ? prevSnap.data() || {} : {};
      const activeTimezone = timezone ?? (typeof prevData.timezone === 'string' && prevData.timezone.trim() ? prevData.timezone.trim() : 'Asia/Kolkata');
      const companyTodayStr = getCompanyNowParts(activeTimezone).dateStr;
      const effectiveFrom = effectiveFromInput || companyTodayStr;
      const isRetroactive = effectiveFrom < companyTodayStr;

      if (isRetroactive && (!confirmRetroactive || !changeReason)) {
        const err: any = new Error(
          `Retroactive policy change (effectiveFrom ${effectiveFrom} < ${companyTodayStr}) requires confirmRetroactive: true and a non-empty changeReason.`
        );
        err.statusCode = 400;
        throw err;
      }

      const resolvedWeeklyOffDays =
        weeklyOffDays !== undefined
          ? weeklyOffDays
          : Array.isArray(prevData.weeklyOffDays)
            ? prevData.weeklyOffDays
            : [0, 6];
      const resolvedHolidays =
        holidays !== undefined
          ? holidays
          : Array.isArray(prevData.holidays)
            ? prevData.holidays
            : [];
      const resolvedGoLiveDate =
        attendanceGoLiveDate !== undefined
          ? attendanceGoLiveDate
          : (prevData.attendanceGoLiveDate ?? null);
      const resolvedCycleStartDay =
        attendanceCycleStartDay !== undefined
          ? attendanceCycleStartDay
          : (typeof prevData.attendanceCycleStartDay === 'number' ? prevData.attendanceCycleStartDay : 1);

      const existingVersions: Array<Record<string, any>> = Array.isArray(prevData.policyVersions)
        ? [...prevData.policyVersions]
        : [];

      // Backward compatibility: capture legacy settings as baseline version before adding first effective-dated version
      if (prevSnap.exists && existingVersions.length === 0) {
        const baselineEffectiveFrom =
          typeof prevData.attendanceGoLiveDate === 'string' && isValidIsoCalendarDate(prevData.attendanceGoLiveDate)
            ? prevData.attendanceGoLiveDate
            : '1970-01-01';
        if (baselineEffectiveFrom < effectiveFrom) {
          existingVersions.push({
            versionId: `v0_${baselineEffectiveFrom}`,
            effectiveFrom: baselineEffectiveFrom,
            shiftStart: typeof prevData.shiftStart === 'string' ? prevData.shiftStart : '09:00',
            shiftEnd: typeof prevData.shiftEnd === 'string' ? prevData.shiftEnd : '17:30',
            gracePeriodMinutes: typeof prevData.gracePeriodMinutes === 'number' ? prevData.gracePeriodMinutes : 10,
            absenceProcessingDelayMinutes:
              typeof prevData.absenceProcessingDelayMinutes === 'number' ? prevData.absenceProcessingDelayMinutes : 30,
            attendanceGoLiveDate: prevData.attendanceGoLiveDate ?? null,
            attendanceCycleStartDay:
              typeof prevData.attendanceCycleStartDay === 'number' ? prevData.attendanceCycleStartDay : 1,
            timezone: typeof prevData.timezone === 'string' ? prevData.timezone : 'Asia/Kolkata',
            weeklyOffDays: Array.isArray(prevData.weeklyOffDays) ? prevData.weeklyOffDays : [0, 6],
            holidays: Array.isArray(prevData.holidays) ? prevData.holidays : [],
            isRetroactive: false,
            createdAt: typeof prevData.updatedAt === 'string' ? prevData.updatedAt : nowIso,
            createdBy: typeof prevData.updatedBy === 'string' ? prevData.updatedBy : 'system',
          });
        }
      }

      const versionId = `v${existingVersions.length + 1}_${effectiveFrom}_${Date.now()}`;
      const newVersion: Record<string, any> = {
        versionId,
        effectiveFrom,
        shiftStart,
        shiftEnd,
        gracePeriodMinutes,
        graceCutoffMinutes,
        absenceProcessingDelayMinutes,
        absenceCutoffMinutes,
        attendanceGoLiveDate: resolvedGoLiveDate,
        attendanceCycleStartDay: resolvedCycleStartDay,
        timezone: activeTimezone,
        weeklyOffDays: resolvedWeeklyOffDays,
        holidays: resolvedHolidays,
        isRetroactive,
        retroactiveConfirmed: isRetroactive ? confirmRetroactive : false,
        ...(changeReason ? { changeReason } : {}),
        createdAt: nowIso,
        createdBy: caller.employeeId,
      };

      const filteredVersions = existingVersions.filter((v) => v.effectiveFrom !== effectiveFrom);
      filteredVersions.push(newVersion);
      filteredVersions.sort((a, b) =>
        String(a.effectiveFrom || '').localeCompare(String(b.effectiveFrom || '')) ||
        String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
      );

      let boundedVersions = filteredVersions;
      const archiveWrites: Array<{
        ref: FirebaseFirestore.DocumentReference;
        yearKey: string;
        versions: Array<Record<string, any>>;
      }> = [];
      let newlyArchivedCount = 0;

      if (filteredVersions.length > INLINE_POLICY_VERSIONS_LIMIT) {
        const overflowCount = filteredVersions.length - INLINE_POLICY_VERSIONS_LIMIT;
        const versionsToArchive = filteredVersions.slice(0, overflowCount);
        boundedVersions = filteredVersions.slice(overflowCount);

        const byYear = new Map<string, Array<Record<string, any>>>();
        for (const v of versionsToArchive) {
          const yearKey = /^\d{4}/.test(String(v.effectiveFrom || ''))
            ? String(v.effectiveFrom).slice(0, 4)
            : '1970';
          const list = byYear.get(yearKey) || [];
          list.push(v);
          byYear.set(yearKey, list);
        }

        const yearEntries = Array.from(byYear.entries());
        const archiveRefs = yearEntries.map(([yearKey]) =>
          db.doc(`companies/${caller.companyId}/settings/attendance_policy_archive_${yearKey}`)
        );
        const archiveSnaps = await Promise.all(archiveRefs.map((r) => tx.get(r)));

        for (let i = 0; i < yearEntries.length; i++) {
          const [yearKey, incoming] = yearEntries[i];
          const existingArch: Array<Record<string, any>> = archiveSnaps[i].exists && Array.isArray(archiveSnaps[i].data()?.versions)
            ? [...archiveSnaps[i].data()!.versions]
            : [];
          const incomingEffectiveSet = new Set(incoming.map((v) => v.effectiveFrom));
          const merged = existingArch.filter((v) => !incomingEffectiveSet.has(v.effectiveFrom));
          newlyArchivedCount += incoming.length - (existingArch.length - merged.length);
          merged.push(...incoming);
          merged.sort((a, b) =>
            String(a.effectiveFrom || '').localeCompare(String(b.effectiveFrom || '')) ||
            String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
          );
          archiveWrites.push({
            ref: archiveRefs[i],
            yearKey,
            versions: merged,
          });
        }
      }

      const prevHasArchived = Boolean(prevData.hasArchivedPolicyVersions);
      const prevArchivedCount =
        typeof prevData.archivedPolicyVersionsCount === 'number' && Number.isFinite(prevData.archivedPolicyVersionsCount)
          ? prevData.archivedPolicyVersionsCount
          : 0;
      const hasArchivedPolicyVersions = prevHasArchived || archiveWrites.length > 0;
      const archivedPolicyVersionsCount = prevArchivedCount + newlyArchivedCount;
      const earliestInlineEffectiveFrom = boundedVersions[0]?.effectiveFrom ?? null;

      // Determine active policy for today (do not silently overwrite today's active fields if effectiveFrom is in the future)
      const activeForToday =
        boundedVersions
          .filter((v) => String(v.effectiveFrom || '') <= companyTodayStr)
          .pop() || newVersion;

      const nextSettings: Record<string, any> = {
        companyId: caller.companyId,
        shiftStart: activeForToday.shiftStart,
        shiftEnd: activeForToday.shiftEnd,
        gracePeriodMinutes: activeForToday.gracePeriodMinutes,
        graceCutoffMinutes: activeForToday.graceCutoffMinutes ?? graceCutoffMinutes,
        absenceProcessingDelayMinutes: activeForToday.absenceProcessingDelayMinutes,
        absenceCutoffMinutes: activeForToday.absenceCutoffMinutes ?? absenceCutoffMinutes,
        geofenceRadiusMeters,
        autoCheckout,
        attendanceGoLiveDate: activeForToday.attendanceGoLiveDate ?? null,
        attendanceCycleStartDay: activeForToday.attendanceCycleStartDay ?? 1,
        timezone: activeForToday.timezone ?? activeTimezone,
        weeklyOffDays: activeForToday.weeklyOffDays ?? resolvedWeeklyOffDays,
        holidays: activeForToday.holidays ?? resolvedHolidays,
        policyVersions: boundedVersions,
        hasArchivedPolicyVersions,
        archivedPolicyVersionsCount,
        earliestInlineEffectiveFrom,
        ...(officeCoordinatesUpdate || {}),
        updatedBy: caller.employeeId,
        updatedAt: nowIso,
      };

      savedSettings = nextSettings;
      for (const aw of archiveWrites) {
        tx.set(
          aw.ref,
          {
            companyId: caller.companyId,
            archiveYear: aw.yearKey,
            versions: aw.versions,
            updatedAt: nowIso,
            updatedBy: caller.employeeId,
          },
          { merge: true }
        );
      }
      tx.set(settingsRef, nextSettings, { merge: true });
      appendAuditLogInTx(tx, db, {
        companyId: caller.companyId,
        actorEmployeeId: caller.employeeId,
        actorRole: caller.role,
        action: isRetroactive ? 'RETROACTIVE_ATTENDANCE_POLICY_UPDATED' : 'ATTENDANCE_SETTINGS_UPDATED',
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
            attendanceGoLiveDate: prevData.attendanceGoLiveDate ?? null,
            attendanceCycleStartDay: prevData.attendanceCycleStartDay ?? null,
            timezone: prevData.timezone ?? null,
            weeklyOffDays: prevData.weeklyOffDays ?? null,
            holidaysCount: Array.isArray(prevData.holidays) ? prevData.holidays.length : null,
            policyVersionsCount: Array.isArray(prevData.policyVersions) ? prevData.policyVersions.length : 0,
          }
          : null,
        after: {
          versionId,
          effectiveFrom,
          isRetroactive,
          retroactiveConfirmed: isRetroactive ? confirmRetroactive : false,
          ...(changeReason ? { changeReason } : {}),
          shiftStart: newVersion.shiftStart,
          shiftEnd: newVersion.shiftEnd,
          gracePeriodMinutes: newVersion.gracePeriodMinutes,
          absenceProcessingDelayMinutes: newVersion.absenceProcessingDelayMinutes,
          geofenceRadiusMeters,
          autoCheckout,
          attendanceGoLiveDate: newVersion.attendanceGoLiveDate,
          attendanceCycleStartDay: newVersion.attendanceCycleStartDay,
          timezone: newVersion.timezone,
          weeklyOffDays: newVersion.weeklyOffDays,
          holidaysCount: newVersion.holidays.length,
          policyVersionsCount: boundedVersions.length,
        },
        details: {
          versionId,
          effectiveFrom,
          isRetroactive,
          changeReason: changeReason || null,
          previousShiftStart: prevData.shiftStart ?? null,
          previousShiftEnd: prevData.shiftEnd ?? null,
          shiftStart: newVersion.shiftStart,
          shiftEnd: newVersion.shiftEnd,
          policyVersionsCount: boundedVersions.length,
        },
      });
    });

    return sendJson(res, 200, {
      success: true,
      settings: savedSettings,
    });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Unable to save attendance settings.',
    });
  }
}
