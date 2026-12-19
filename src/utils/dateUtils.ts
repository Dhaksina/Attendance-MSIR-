export const IST_TIMEZONE = 'Asia/Kolkata';

export interface IstNowParts {
  year: number;
  month: number; // 1-12
  month0: number; // 0-11
  day: number;
  hour: number;
  minute: number;
  second: number;
  dateStr: string; // YYYY-MM-DD
}

const istFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: IST_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

export function isValidIanaTimeZone(timeZone: string | undefined | null): boolean {
  if (!timeZone || typeof timeZone !== 'string' || !timeZone.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: timeZone.trim() }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

export function getCompanyNowParts(
  timeZone: string = IST_TIMEZONE,
  date: Date = new Date()
): IstNowParts {
  const safeTz = isValidIanaTimeZone(timeZone) ? timeZone.trim() : IST_TIMEZONE;
  const formatter =
    safeTz === IST_TIMEZONE
      ? istFormatter
      : new Intl.DateTimeFormat('en-CA', {
          timeZone: safeTz,
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: false,
        });
  const partsMap: Record<string, string> = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') {
      partsMap[part.type] = part.value;
    }
  }
  const year = Number(partsMap.year);
  const month = Number(partsMap.month);
  const day = Number(partsMap.day);
  const rawHour = Number(partsMap.hour);
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(partsMap.minute);
  const second = Number(partsMap.second);

  return {
    year,
    month,
    month0: month - 1,
    day,
    hour,
    minute,
    second,
    dateStr: `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
  };
}

export function getCompanyDateString(timeZone: string = IST_TIMEZONE, date: Date = new Date()): string {
  return getCompanyNowParts(timeZone, date).dateStr;
}

export function getCompanyNow(timeZone: string = IST_TIMEZONE, date: Date = new Date()): Date {
  const p = getCompanyNowParts(timeZone, date);
  return new Date(p.year, p.month0, p.day, p.hour, p.minute, p.second, 0);
}

export function getIstNowParts(date: Date = new Date()): IstNowParts {
  return getCompanyNowParts(IST_TIMEZONE, date);
}

export function getIstDateString(date: Date = new Date()): string {
  return getIstNowParts(date).dateStr;
}

/**
 * Returns a Date constructed at IST year/month/day so standard local getters
 * (`getFullYear()`, `getMonth()`, `getDate()`) match the current IST calendar date.
 */
export function getIstNow(date: Date = new Date()): Date {
  const p = getIstNowParts(date);
  return new Date(p.year, p.month0, p.day, p.hour, p.minute, p.second, 0);
}

export function formatIsoDate(year: number, month0: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month0 + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function parseIsoDateParts(
  dateStr: string | undefined | null
): { year: number; month: number; month0: number; day: number } | null {
  if (!dateStr || typeof dateStr !== 'string') return null;
  const trimmed = dateStr.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const verify = new Date(Date.UTC(year, month - 1, day));
  if (
    verify.getUTCFullYear() !== year ||
    verify.getUTCMonth() !== month - 1 ||
    verify.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, month0: month - 1, day };
}

export function parseIsoDateLocal(dateStr: string | undefined | null): Date | null {
  const parts = parseIsoDateParts(dateStr);
  if (!parts) return null;
  return new Date(parts.year, parts.month0, parts.day, 12, 0, 0, 0);
}

/**
 * Normalize an arbitrary date string (e.g. `2026-10-05`, `2026-10-05T12:00:00Z`)
 * to `YYYY-MM-DD`. Returns empty string if unparseable.
 */
export function normalizeToIsoDateString(value: string | undefined | null): string {
  if (!value || typeof value !== 'string') return '';
  const trimmed = value.trim();
  const direct = parseIsoDateParts(trimmed);
  if (direct) return trimmed;
  const prefixMatch = /^(\d{4}-\d{2}-\d{2})T/.exec(trimmed);
  if (prefixMatch && parseIsoDateParts(prefixMatch[1])) {
    // If ISO timestamp has explicit Z or offset, convert in IST
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) {
      return getIstDateString(parsed);
    }
    return prefixMatch[1];
  }
  const d = new Date(trimmed);
  if (!Number.isNaN(d.getTime())) {
    return getIstDateString(d);
  }
  return '';
}

export function getDaysInMonthUtc(year: number, month0: number): number {
  return new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();
}

export function getWeekdayFromIso(dateStr: string): number {
  const parts = parseIsoDateParts(dateStr);
  if (!parts) return -1;
  return new Date(Date.UTC(parts.year, parts.month0, parts.day)).getUTCDay();
}

export const DEFAULT_WEEKLY_OFF_DAYS = [0, 6]; // Sunday (0) & Saturday (6)

export function isWeekendIso(
  dateStr: string,
  weeklyOffDays: number[] = DEFAULT_WEEKLY_OFF_DAYS
): boolean {
  const dayOfWeek = getWeekdayFromIso(dateStr);
  if (dayOfWeek < 0) return false;
  return weeklyOffDays.includes(dayOfWeek);
}

export function enumerateIsoDates(fromStr: string, toStr: string): string[] {
  const fromParts = parseIsoDateParts(fromStr);
  const toParts = parseIsoDateParts(toStr);
  if (!fromParts || !toParts) return [];
  let cursor = Date.UTC(fromParts.year, fromParts.month0, fromParts.day);
  const end = Date.UTC(toParts.year, toParts.month0, toParts.day);
  if (cursor > end) return [];

  const result: string[] = [];
  const oneDayMs = 86_400_000;
  // Cap at 731 days (2 years) to avoid pathological loops on malformed dates
  while (cursor <= end && result.length < 731) {
    const d = new Date(cursor);
    result.push(formatIsoDate(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    cursor += oneDayMs;
  }
  return result;
}

export function countWorkingDaysIso(
  fromStr: string,
  toStr: string,
  holidayDates?: Set<string> | string[],
  weeklyOffDays: number[] = DEFAULT_WEEKLY_OFF_DAYS
): number {
  const dates = enumerateIsoDates(fromStr, toStr);
  if (dates.length === 0) return 0;
  const holidaySet =
    holidayDates instanceof Set ? holidayDates : new Set(holidayDates || []);
  let count = 0;
  for (const iso of dates) {
    if (!isWeekendIso(iso, weeklyOffDays) && !holidaySet.has(iso)) {
      count += 1;
    }
  }
  return count;
}

export function getIstCurrentWeekDates(date: Date = new Date()): string[] {
  const todayIso = getIstDateString(date);
  const parts = parseIsoDateParts(todayIso);
  if (!parts) return [];
  const todayUtc = Date.UTC(parts.year, parts.month0, parts.day);
  const dow = new Date(todayUtc).getUTCDay(); // 0=Sun..6=Sat
  const offsetToMonday = dow === 0 ? -6 : 1 - dow;
  const mondayUtc = todayUtc + offsetToMonday * 86_400_000;
  const dates: string[] = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(mondayUtc + i * 86_400_000);
    dates.push(formatIsoDate(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  }
  return dates;
}

export function formatIstDisplayDate(dateStr?: string): string {
  const target = dateStr
    ? parseIsoDateLocal(dateStr)
    : getIstNow();
  if (!target) return dateStr || '';
  return target.toLocaleDateString('en-IN', {
    weekday: 'long',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

export function addDaysIso(dateStr: string, deltaDays: number): string {
  const parts = parseIsoDateParts(dateStr);
  if (!parts) return dateStr;
  const utc = Date.UTC(parts.year, parts.month0, parts.day) + deltaDays * 86_400_000;
  const d = new Date(utc);
  return formatIsoDate(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/**
 * Computes contiguous, non-overlapping attendance period boundaries for `(year, month0)`
 * given a company-configured `cycleStartDay` (1..31, default 1).
 * Short months (e.g. Feb with cycleStartDay=30/31) clamp safely without gaps or overlaps.
 */
export function getAttendanceCycleRange(
  year: number,
  month0: number,
  cycleStartDay: number = 1
): { startDate: string; endDate: string; dates: string[]; daysInCycle: number } {
  const safeDay = Number.isInteger(cycleStartDay) ? Math.min(31, Math.max(1, cycleStartDay)) : 1;
  let startDate: string;
  let endDate: string;

  if (safeDay === 1) {
    const dim = new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();
    startDate = formatIsoDate(year, month0, 1);
    endDate = formatIsoDate(year, month0, dim);
  } else {
    const prevYear = month0 === 0 ? year - 1 : year;
    const prevMonth0 = month0 === 0 ? 11 : month0 - 1;
    const prevDim = new Date(Date.UTC(prevYear, prevMonth0 + 1, 0)).getUTCDate();
    const curDim = new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();

    const startDayClamped = Math.min(safeDay, prevDim);
    const nextCycleStartClamped = Math.min(safeDay, curDim);

    startDate = formatIsoDate(prevYear, prevMonth0, startDayClamped);
    const nextCycleStartDate = formatIsoDate(year, month0, nextCycleStartClamped);
    endDate = addDaysIso(nextCycleStartDate, -1);
  }

  const dates: string[] = [];
  let cursor = startDate;
  while (cursor <= endDate && dates.length < 35) {
    dates.push(cursor);
    cursor = addDaysIso(cursor, 1);
  }

  return {
    startDate,
    endDate,
    dates,
    daysInCycle: dates.length,
  };
}
