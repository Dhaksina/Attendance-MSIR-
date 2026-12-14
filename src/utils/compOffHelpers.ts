import { CompOffCredit, CompOffPayout, CompanyHolidayConfig, DailyAttendanceRecord, EmployeeDirectoryItem } from '../types';
import { DEFAULT_COMPANY_HOLIDAYS } from './monthlyAttendanceReport';
import {
  DEFAULT_WEEKLY_OFF_DAYS,
  getIstDateString,
  getWeekdayFromIso,
  normalizeToIsoDateString,
} from './dateUtils';
import {
  DualMoneyReadOptions,
  safeReadMoneyPaise,
  safeReadOptionalMoneyPaise,
} from './moneyEngine';

const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export interface SundayAttendanceCandidate {
  key: string;
  employeeId: string;
  employeeName: string;
  date: string;
  dayName: string;
  checkIn: string;
  checkOut: string | null;
  workingHours: string;
  location?: string;
  attendanceId: string;
  record: DailyAttendanceRecord;
}

export type WeeklyOffAttendanceCandidate = SundayAttendanceCandidate;

export interface EmployeeScopeMetadata {
  joiningDate?: string;
  relievingDate?: string | null;
  status?: string;
}

/**
 * Derives pending verified weekly-off Present attendance punches (respecting each
 * company's configured weeklyOffDays & holidays) that have not yet been decided
 * (Available / Used / Paid / Rejected) in comp_off_ledger.
 */
export function getPendingWeeklyOffAttendanceApprovals(params: {
  attendanceHistory: DailyAttendanceRecord[];
  compOffCredits: CompOffCredit[];
  allowedEmployeeIds?: Set<string>;
  excludeEmployeeId?: string;
  todayIso?: string;
  weeklyOffDays?: number[];
  holidays?: Array<CompanyHolidayConfig | string>;
  employeeById?: Map<string, EmployeeScopeMetadata>;
}): SundayAttendanceCandidate[] {
  const {
    attendanceHistory,
    compOffCredits,
    allowedEmployeeIds,
    excludeEmployeeId,
    todayIso = getIstDateString(),
    weeklyOffDays,
    holidays,
    employeeById,
  } = params;

  const weeklyOffSet = new Set<number>(
    Array.isArray(weeklyOffDays)
      ? weeklyOffDays.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6)
      : DEFAULT_WEEKLY_OFF_DAYS
  );

  const holidayDateSet = new Set<string>(
    Array.isArray(holidays)
      ? holidays
          .map((h) => (typeof h === 'string' ? normalizeToIsoDateString(h) : normalizeToIsoDateString(h?.date)))
          .filter(Boolean)
      : DEFAULT_COMPANY_HOLIDAYS.map((h) => h.date)
  );

  const excludedLower = (excludeEmployeeId || '').trim().toLowerCase();
  const decidedKeys = new Set(
    compOffCredits
      .filter((c) => c.employeeId && c.earnedDate)
      .map((c) => `${c.employeeId.trim().toLowerCase()}_${normalizeToIsoDateString(c.earnedDate)}`)
  );

  const seenKeys = new Set<string>();
  const pending: SundayAttendanceCandidate[] = [];

  for (const rec of attendanceHistory) {
    const empId = (rec.employeeId || '').trim();
    if (!empId) continue;
    const empLower = empId.toLowerCase();
    if (excludedLower && empLower === excludedLower) continue;
    if (allowedEmployeeIds && !allowedEmployeeIds.has(empLower)) continue;

    const checkInStr = String(rec.checkIn || '').trim();
    const checkOutStr = String(rec.checkOut || '').trim();
    if (
      rec.status !== 'Present' ||
      !checkInStr ||
      !checkOutStr ||
      checkOutStr === '-' ||
      Boolean((rec as any).isIncomplete)
    ) {
      continue;
    }

    const normDate = normalizeToIsoDateString(rec.date);
    if (!normDate || normDate > todayIso) continue;
    if (holidayDateSet.has(normDate)) continue;

    const dow = getWeekdayFromIso(normDate);
    if (dow < 0 || !weeklyOffSet.has(dow)) continue;

    if (employeeById) {
      const empMeta = employeeById.get(empLower) || employeeById.get(empId);
      if (empMeta) {
        if (empMeta.joiningDate && normDate < empMeta.joiningDate) continue;
        if (empMeta.relievingDate && normDate > empMeta.relievingDate) continue;
      }
    }

    const key = `${empLower}_${normDate}`;
    if (decidedKeys.has(key) || seenKeys.has(key)) continue;
    seenKeys.add(key);

    pending.push({
      key: `${empId}_${normDate}`,
      employeeId: empId,
      employeeName: rec.employeeName || empId,
      date: normDate,
      dayName: WEEKDAY_NAMES[dow] || 'Weekly Off',
      checkIn: checkInStr,
      checkOut: checkOutStr,
      workingHours: rec.workingHours && rec.workingHours !== '-' ? rec.workingHours : '-',
      location: rec.location || rec.locationData?.address,
      attendanceId: rec.id || `${empId}_${normDate}`,
      record: rec,
    });
  }

  return pending.sort((a, b) => b.date.localeCompare(a.date) || a.employeeId.localeCompare(b.employeeId));
}

export const getPendingSundayAttendanceApprovals = getPendingWeeklyOffAttendanceApprovals;

/**
 * Resolves authoritative employee monthly gross salary in integer paise using `grossSalaryPaise`
 * when present, falling back cleanly to legacy `grossSalary` without silent overwrite.
 */
export function getEmployeeGrossSalaryPaise(
  emp: Partial<Pick<EmployeeDirectoryItem, 'employeeId' | 'grossSalary' | 'grossSalaryPaise'>> | null | undefined,
  options: Omit<DualMoneyReadOptions, 'defaultPaise' | 'strictOnMismatch'> = {}
): number | undefined {
  if (!emp) return undefined;
  return safeReadOptionalMoneyPaise(emp as Record<string, any>, 'grossSalaryPaise', 'grossSalary', {
    ...options,
    contextLabel: options.contextLabel ?? (emp.employeeId ? `employee:${emp.employeeId}` : 'employee'),
  });
}

/**
 * Resolves authoritative paid amount in integer paise for a Comp Off ledger entry.
 */
export function getCompOffCreditPaidPaise(
  credit: Partial<Pick<CompOffCredit, 'id' | 'paidAmount' | 'paidAmountPaise'>> | null | undefined,
  options: Omit<DualMoneyReadOptions, 'strictOnMismatch'> = {}
): number {
  if (!credit) return 0;
  return safeReadMoneyPaise(credit as Record<string, any>, 'paidAmountPaise', 'paidAmount', {
    ...options,
    contextLabel: options.contextLabel ?? (credit.id ? `compOffCredit:${credit.id}` : 'compOffCredit'),
  });
}

/**
 * Resolves authoritative integer paise amounts for a Comp Off payout record (`grossSalaryPaise`,
 * `perDayRatePaise`, `totalPayoutPaise`, and `perCreditPaiseList`), preferring `*Paise` fields
 * while preserving exact backward compatibility with historical rupee-only payout documents.
 */
export function getCompOffPayoutAmountsPaise(
  payout:
    | Partial<
        Pick<
          CompOffPayout,
          | 'id'
          | 'grossSalary'
          | 'grossSalaryPaise'
          | 'perDayRate'
          | 'perDayRatePaise'
          | 'totalPayoutAmount'
          | 'totalPayoutPaise'
          | 'perCreditPaiseList'
        >
      >
    | null
    | undefined,
  options: Omit<DualMoneyReadOptions, 'defaultPaise' | 'strictOnMismatch'> = {}
): {
  grossSalaryPaise: number;
  perDayRatePaise: number;
  totalPayoutPaise: number;
  perCreditPaiseList: number[];
} {
  if (!payout) {
    return {
      grossSalaryPaise: 0,
      perDayRatePaise: 0,
      totalPayoutPaise: 0,
      perCreditPaiseList: [],
    };
  }
  const baseLabel = options.contextLabel ?? (payout.id ? `compOffPayout:${payout.id}` : 'compOffPayout');
  const rec = payout as Record<string, any>;
  return {
    grossSalaryPaise: safeReadMoneyPaise(rec, 'grossSalaryPaise', 'grossSalary', {
      ...options,
      contextLabel: `${baseLabel}:grossSalary`,
    }),
    perDayRatePaise: safeReadMoneyPaise(rec, 'perDayRatePaise', 'perDayRate', {
      ...options,
      contextLabel: `${baseLabel}:perDayRate`,
    }),
    totalPayoutPaise: safeReadMoneyPaise(rec, 'totalPayoutPaise', 'totalPayoutAmount', {
      ...options,
      contextLabel: `${baseLabel}:totalPayoutAmount`,
    }),
    perCreditPaiseList: Array.isArray(payout.perCreditPaiseList)
      ? payout.perCreditPaiseList.filter((v): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)
      : [],
  };
}
