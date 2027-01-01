import { CompOffCredit, CompOffPayout, CompanyHolidayConfig, DailyAttendanceRecord, EmployeeDirectoryItem } from '../types';
import type { CompanyHoliday } from './monthlyAttendanceReport';
import {
  DEFAULT_WEEKLY_OFF_DAYS,
  getIstDateString,
  getWeekdayFromIso,
  normalizeToIsoDateString,
} from './dateUtils';
import {
  DualMoneyReadOptions,
  allocateCompOffPayoutPaise,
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
      : []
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

export function getCompOffCreditAwardDate(credit: Partial<CompOffCredit>): string {
  return (
    normalizeToIsoDateString(credit.awardedDate) ||
    normalizeToIsoDateString(String(credit.createdAt || '').slice(0, 10)) ||
    normalizeToIsoDateString(credit.earnedDate)
  );
}

/**
 * Unified Comp Off Usage Rule:
 * - Credit must be Available (not Used, Paid, Expired, or Rejected)
 * - Leave date must be strictly after the credit award date & worked date
 * - Leave date must fall in the same calendar month (YYYY-MM) as the credit
 * - Leave request submission date must be on or after the credit award date
 */
export function isCompOffCreditEligibleForLeave(
  credit: Partial<CompOffCredit>,
  leaveDateIso: string,
  submissionDateIso: string
): boolean {
  if (credit.status !== 'Available' || credit.payoutId || credit.usedLeaveRequestId || credit.expiredAt) {
    return false;
  }
  const leaveDate = normalizeToIsoDateString(leaveDateIso);
  const earnedDate = normalizeToIsoDateString(credit.earnedDate);
  const awardDate = getCompOffCreditAwardDate(credit);
  const subDate = normalizeToIsoDateString(submissionDateIso) || leaveDate;
  if (!leaveDate || !earnedDate || !awardDate) return false;
  if (leaveDate.slice(0, 7) !== earnedDate.slice(0, 7)) return false;
  if (leaveDate <= awardDate || leaveDate <= earnedDate) return false;
  if (subDate < awardDate) return false;
  return true;
}

export function isLegacyRetrospectiveCompOffCredit(credit: Partial<CompOffCredit>): boolean {
  if (credit.legacyPolicyFlag) return true;
  if (credit.status !== 'Used') return false;
  const usedDate = normalizeToIsoDateString(credit.usedDate);
  const earnedDate = normalizeToIsoDateString(credit.earnedDate);
  const awardDate = getCompOffCreditAwardDate(credit);
  if (!usedDate || !earnedDate) return false;
  return usedDate <= earnedDate || (Boolean(awardDate) && usedDate <= awardDate);
}

export interface CompOffDisplayState {
  label: 'Available' | 'Pending Payout' | 'Used' | 'Paid Out' | 'Expired' | 'Rejected';
  isLeaveUsable: boolean;
  isPendingPayout: boolean;
  tone: 'success' | 'warning' | 'info' | 'neutral' | 'danger';
}

export function getCompOffDisplayState(
  credit: Partial<CompOffCredit>,
  currentMonthKey?: string
): CompOffDisplayState {
  if (credit.status === 'Used') {
    return { label: 'Used', isLeaveUsable: false, isPendingPayout: false, tone: 'info' };
  }
  if (credit.status === 'Paid') {
    return { label: 'Paid Out', isLeaveUsable: false, isPendingPayout: false, tone: 'info' };
  }
  if (credit.status === 'Expired') {
    return { label: 'Expired', isLeaveUsable: false, isPendingPayout: false, tone: 'neutral' };
  }
  if (credit.status === 'Rejected') {
    return { label: 'Rejected', isLeaveUsable: false, isPendingPayout: false, tone: 'danger' };
  }
  const activeMonth = (currentMonthKey || getIstDateString().slice(0, 7)).slice(0, 7);
  const earnedMonth = normalizeToIsoDateString(credit.earnedDate).slice(0, 7);
  if (earnedMonth && activeMonth && earnedMonth < activeMonth) {
    return { label: 'Pending Payout', isLeaveUsable: false, isPendingPayout: true, tone: 'warning' };
  }
  return { label: 'Available', isLeaveUsable: true, isPendingPayout: false, tone: 'success' };
}

export interface CompOffLedgerSummary {
  earned: number;
  available: number;
  used: number;
  paidOut: number;
  expired: number;
  rejected: number;
}

export interface CompOffLedgerSummaryWithPending extends CompOffLedgerSummary {
  pendingPayout: number;
}

export function summarizeCompOffCredits(credits: Array<Partial<CompOffCredit>>): CompOffLedgerSummary {
  let earned = 0;
  let available = 0;
  let used = 0;
  let paidOut = 0;
  let expired = 0;
  let rejected = 0;
  for (const c of credits) {
    if (c.status === 'Rejected') {
      rejected += 1;
      continue;
    }
    earned += 1;
    if (c.status === 'Available') available += 1;
    else if (c.status === 'Used') used += 1;
    else if (c.status === 'Paid') paidOut += 1;
    else if (c.status === 'Expired') expired += 1;
  }
  return { earned, available, used, paidOut, expired, rejected };
}

export function summarizeCompOffCreditsWithPendingPayout(
  credits: Array<Partial<CompOffCredit>>,
  currentMonthKey?: string
): CompOffLedgerSummaryWithPending {
  let earned = 0;
  let available = 0;
  let pendingPayout = 0;
  let used = 0;
  let paidOut = 0;
  let expired = 0;
  let rejected = 0;
  for (const c of credits) {
    if (c.status === 'Rejected') {
      rejected += 1;
      continue;
    }
    earned += 1;
    if (c.status === 'Available') {
      const display = getCompOffDisplayState(c, currentMonthKey);
      if (display.isPendingPayout) pendingPayout += 1;
      else available += 1;
    } else if (c.status === 'Used') used += 1;
    else if (c.status === 'Paid') paidOut += 1;
    else if (c.status === 'Expired') expired += 1;
  }
  return { earned, available, pendingPayout, used, paidOut, expired, rejected };
}

export interface EligibleCompOffPayoutRow {
  employeeId: string;
  employeeName: string;
  department: string;
  grossSalaryPaise: number | null;
  hasValidSalary: boolean;
  eligibleCreditCount: number;
  eligibleCreditIds: string[];
  perCreditPaise: number;
  totalPayoutPaise: number;
  alreadyPaidForMonth: boolean;
}

/**
 * Month-end Comp Off payout is allowed only after the calendar month is completely finished
 * (i.e. strictly before the current company/IST month YYYY-MM).
 */
export function isMonthCompletedForCompOffPayout(
  monthKey: string,
  currentMonthKey: string = getIstDateString().slice(0, 7)
): boolean {
  const m = String(monthKey || '').trim();
  const cur = String(currentMonthKey || '').trim();
  if (!/^\d{4}-\d{2}$/.test(m) || !/^\d{4}-\d{2}$/.test(cur)) return false;
  return m < cur;
}

export function getCompOffPayoutEligibleFromDate(monthKey: string): string {
  const m = String(monthKey || '').trim();
  if (!/^\d{4}-\d{2}$/.test(m)) return '';
  const [yStr, mStr] = m.split('-');
  const yr = Number(yStr);
  const mo = Number(mStr);
  const nextYr = mo === 12 ? yr + 1 : yr;
  const nextMo = mo === 12 ? 1 : mo + 1;
  return `${nextYr}-${String(nextMo).padStart(2, '0')}-01`;
}

/**
 * Computes integer-paise month-end Comp Off payout preview rows for all active non-admin employees
 * who have at least one eligible unused Available credit earned in `monthKey`.
 */
export function computeEligibleCompOffPayoutPreview(params: {
  employees: EmployeeDirectoryItem[];
  compOffCredits: CompOffCredit[];
  compOffPayouts: CompOffPayout[];
  monthKey: string;
  currentMonthKey?: string;
}): EligibleCompOffPayoutRow[] {
  const { employees, compOffCredits, compOffPayouts, monthKey, currentMonthKey } = params;
  if (!isMonthCompletedForCompOffPayout(monthKey, currentMonthKey)) return [];

  const paidEmployeeMonthKeys = new Set(
    compOffPayouts
      .filter((p) => p.status !== 'Reversed' && String(p.monthKey || '').trim() === monthKey)
      .map((p) => String(p.employeeId || '').trim().toLowerCase())
      .filter(Boolean)
  );

  const rows: EligibleCompOffPayoutRow[] = [];
  for (const emp of employees) {
    if (!emp?.employeeId || emp.role === 'admin') continue;
    if (emp.status && emp.status !== 'Active') continue;

    const empIdLower = emp.employeeId.trim().toLowerCase();
    const eligibleCredits = compOffCredits.filter(
      (c) =>
        String(c.employeeId || '').trim().toLowerCase() === empIdLower &&
        c.status === 'Available' &&
        !c.usedLeaveRequestId &&
        !c.payoutId &&
        !c.expiredAt &&
        normalizeToIsoDateString(c.earnedDate).slice(0, 7) === monthKey
    );

    if (eligibleCredits.length === 0) continue;

    const alreadyPaidForMonth = paidEmployeeMonthKeys.has(empIdLower);
    const grossPaise = getEmployeeGrossSalaryPaise(emp);
    const hasValidSalary = grossPaise !== undefined && grossPaise > 0;
    const alloc = hasValidSalary
      ? allocateCompOffPayoutPaise(grossPaise!, eligibleCredits.length)
      : null;

    rows.push({
      employeeId: emp.employeeId,
      employeeName: emp.fullName || emp.employeeId,
      department: emp.department || '',
      grossSalaryPaise: hasValidSalary ? grossPaise! : null,
      hasValidSalary,
      eligibleCreditCount: eligibleCredits.length,
      eligibleCreditIds: eligibleCredits.map((c) => c.id),
      perCreditPaise: alloc ? alloc.nominalPerDayPaise : 0,
      totalPayoutPaise: alloc ? alloc.totalPayoutPaise : 0,
      alreadyPaidForMonth,
    });
  }

  return rows.sort((a, b) => a.employeeId.localeCompare(b.employeeId));
}

/**
 * Strictly scopes Comp Off ledger or payout history records to a selected employee when provided.
 */
export function filterCompOffRecordsByEmployee<T extends { employeeId?: string }>(
  records: T[],
  selectedEmployeeId?: string | null
): T[] {
  const target = String(selectedEmployeeId || '').trim().toLowerCase();
  if (!target) return records;
  return records.filter((r) => String(r.employeeId || '').trim().toLowerCase() === target);
}

/**
 * Filters Comp Off ledger credits by earning month (YYYY-MM) when `monthKey` is provided.
 */
export function filterCompOffCreditsByMonth(
  credits: CompOffCredit[],
  monthKey?: string | null
): CompOffCredit[] {
  const targetMonth = String(monthKey || '').trim();
  if (!targetMonth) return credits;
  return credits.filter((c) => normalizeToIsoDateString(c.earnedDate).slice(0, 7) === targetMonth);
}

/**
 * Filters Comp Off payout history by settlement month (YYYY-MM) when `monthKey` is provided.
 */
export function filterCompOffPayoutsByMonth(
  payouts: CompOffPayout[],
  monthKey?: string | null
): CompOffPayout[] {
  const targetMonth = String(monthKey || '').trim();
  if (!targetMonth) return payouts;
  return payouts.filter((p) => String(p.monthKey || '').trim() === targetMonth);
}

export type IndividualCompOffPayoutStatus =
  | { state: 'month_not_completed'; eligibleFromDate: string }
  | { state: 'eligible'; previewRow: EligibleCompOffPayoutRow }
  | { state: 'already_paid'; payout: CompOffPayout; payoutTotalPaise: number }
  | { state: 'no_unused_credits' }
  | { state: 'no_credits' };

/**
 * Resolves the clear Individual Payout UI state for a selected employee and month.
 */
export function getIndividualCompOffPayoutStatus(params: {
  employee: EmployeeDirectoryItem | null;
  compOffCredits: CompOffCredit[];
  compOffPayouts: CompOffPayout[];
  monthKey: string;
  currentMonthKey?: string;
}): IndividualCompOffPayoutStatus {
  const { employee, compOffCredits, compOffPayouts, monthKey, currentMonthKey } = params;
  if (!isMonthCompletedForCompOffPayout(monthKey, currentMonthKey)) {
    return {
      state: 'month_not_completed',
      eligibleFromDate: getCompOffPayoutEligibleFromDate(monthKey),
    };
  }
  if (!employee?.employeeId) return { state: 'no_credits' };

  const empIdLower = employee.employeeId.trim().toLowerCase();
  const previewRows = computeEligibleCompOffPayoutPreview({
    employees: [employee],
    compOffCredits,
    compOffPayouts,
    monthKey,
    currentMonthKey,
  });
  const previewRow = previewRows[0] || null;
  const existingPayout =
    compOffPayouts.find(
      (p) =>
        p.status !== 'Reversed' &&
        String(p.employeeId || '').trim().toLowerCase() === empIdLower &&
        String(p.monthKey || '').trim() === String(monthKey || '').trim()
    ) || null;

  if (existingPayout && (!previewRow || previewRow.alreadyPaidForMonth)) {
    const amounts = getCompOffPayoutAmountsPaise(existingPayout);
    return {
      state: 'already_paid',
      payout: existingPayout,
      payoutTotalPaise: amounts.totalPayoutPaise,
    };
  }

  if (previewRow) {
    return { state: 'eligible', previewRow };
  }

  const empCredits = filterCompOffRecordsByEmployee(compOffCredits, employee.employeeId);
  if (empCredits.length === 0) {
    return { state: 'no_credits' };
  }

  return { state: 'no_unused_credits' };
}
