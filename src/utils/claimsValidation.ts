import {
  CompanyClaimsSettings,
  ExpenseCategoryKey,
  ExpenseEntry,
  LateSubmissionException,
  SiteVisit,
  TravelScope,
} from '../types/claims';
import { addINR, computeBikeExpensePaise, formatINR, fromPaise, multiplyINR, toPaise } from './claimsCurrency';
import { getIstDateString, getIstNow, getIstNowParts, parseIsoDateParts } from './dateUtils';

export const MANUAL_EXPENSE_CATEGORY_KEYS: ExpenseCategoryKey[] = [
  'public_transport',
  'cab_taxi',
  'own_bike',
  'lodge_hotel',
  'meals',
  'parking',
  'tolls',
  'other_approved',
];

export const getDaysBetweenDates = (startDate: string, endDate: string): number => {
  if (!startDate || !endDate) return 1;
  const sp = parseIsoDateParts(startDate);
  const ep = parseIsoDateParts(endDate);
  if (!sp || !ep) return 1;
  const sUtc = Date.UTC(sp.year, sp.month0, sp.day);
  const eUtc = Date.UTC(ep.year, ep.month0, ep.day);
  const diffDays = Math.round((eUtc - sUtc) / (1000 * 60 * 60 * 24));
  return Math.max(1, diffDays);
};

export const getClaimDeadlineDate = (claimMonthKey: string, deadlineDay: number): Date => {
  const ist = getIstNowParts();
  const [yStr, mStr] = claimMonthKey.split('-');
  const year = parseInt(yStr, 10) || ist.year;
  const month = parseInt(mStr, 10) || ist.month; // 1-12
  // Following month on deadlineDay at 23:59:59.999 IST (+05:30)
  const targetUtcRef = new Date(Date.UTC(year, month, 1));
  const targetYear = targetUtcRef.getUTCFullYear();
  const targetMonth = String(targetUtcRef.getUTCMonth() + 1).padStart(2, '0');
  const targetDay = String(Math.min(28, Math.max(1, deadlineDay))).padStart(2, '0');
  return new Date(`${targetYear}-${targetMonth}-${targetDay}T23:59:59.999+05:30`);
};

export interface DeadlineCheckResult {
  deadlineDate: Date;
  deadlineLabel: string;
  isPastDeadline: boolean;
  canSubmit: boolean;
  isLateSubmission: boolean;
  matchingException?: LateSubmissionException;
  message: string;
}

export const checkSubmissionDeadline = (
  claimMonthKey: string,
  employeeId: string,
  settings: CompanyClaimsSettings,
  now: Date = getIstNow()
): DeadlineCheckResult => {
  const deadlineDate = getClaimDeadlineDate(claimMonthKey, settings.submissionDeadlineDay);
  const deadlineLabel = deadlineDate.toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });

  const isPastDeadline = now.getTime() > deadlineDate.getTime();
  if (!isPastDeadline) {
    return {
      deadlineDate,
      deadlineLabel,
      isPastDeadline: false,
      canSubmit: true,
      isLateSubmission: false,
      message: `Submission open until ${deadlineLabel}.`,
    };
  }

  const todayStr = getIstDateString(now);
  const matchingException = settings.allowLateSubmissionsWithException
    ? (settings.lateSubmissionExceptions || []).find(
        (ex) =>
          ex.employeeId.toLowerCase() === employeeId.toLowerCase() &&
          ex.claimMonth === claimMonthKey &&
          ex.extendedUntilDate >= todayStr
      )
    : undefined;

  if (matchingException) {
    return {
      deadlineDate,
      deadlineLabel,
      isPastDeadline: true,
      canSubmit: true,
      isLateSubmission: true,
      matchingException,
      message: `Deadline (${deadlineLabel}) passed. Admin exception authorized until ${matchingException.extendedUntilDate}.`,
    };
  }

  return {
    deadlineDate,
    deadlineLabel,
    isPastDeadline: true,
    canSubmit: false,
    isLateSubmission: true,
    message: `Submission deadline (${deadlineLabel}) has passed for ${claimMonthKey}. Request an Admin Late Submission Exception in Claims Settings to submit.`,
  };
};

export const getCategoryCapForEmployee = (
  categoryKey: ExpenseCategoryKey,
  travelScope: TravelScope,
  designation: string,
  settings: CompanyClaimsSettings,
  stayNights: number = 1
): { hasCap: boolean; capLimit: number | null } => {
  if (categoryKey === 'parking' || categoryKey === 'tolls' || categoryKey === 'own_bike' || categoryKey === 'site_allowance') {
    return { hasCap: false, capLimit: null };
  }

  const catConfig = settings.categories.find((c) => c.key === categoryKey);
  if (!catConfig || !catConfig.hasCap) {
    return { hasCap: false, capLimit: null };
  }

  if (categoryKey === 'lodge_hotel' || categoryKey === 'meals') {
    const desigMatch = settings.designationCaps.find(
      (d) => d.designation.toLowerCase() === (designation || '').toLowerCase()
    );
    if (desigMatch) {
      if (categoryKey === 'meals') {
        return {
          hasCap: true,
          capLimit:
            travelScope === 'Local'
              ? desigMatch.mealLocalDailyCap
              : desigMatch.mealOutstationDailyCap,
        };
      }
      const perNight =
        travelScope === 'Local'
          ? desigMatch.lodgeLocalDailyCap
          : desigMatch.lodgeOutstationDailyCap;
      return {
        hasCap: true,
        capLimit: multiplyINR(perNight, Math.max(1, stayNights)),
      };
    }
  }

  const baseCap = travelScope === 'Local' ? catConfig.localCap : catConfig.outstationCap;
  if (baseCap === null || baseCap === undefined) {
    return { hasCap: false, capLimit: null };
  }
  return {
    hasCap: true,
    capLimit: categoryKey === 'lodge_hotel' ? multiplyINR(baseCap, Math.max(1, stayNights)) : baseCap,
  };
};

export interface EvaluatedClaimResult {
  visits: SiteVisit[];
  dailyMealTotals: Record<string, { total: number; hasReceipt: boolean; count: number }>;
  totalClaimed: number;
  personalClaimed: number;
  advanceClaimed: number;
  hasExcessClaims: boolean;
  validationErrors: string[];
  validationWarnings: string[];
}

const PETROL_KEYWORDS_REGEX = /\b(petrol|fuel|gasoline|diesel)\b/i;

export const evaluateClaimRulesAndTotals = (
  rawVisits: SiteVisit[],
  designation: string,
  settings: CompanyClaimsSettings
): EvaluatedClaimResult => {
  const validationErrors: string[] = [];
  const validationWarnings: string[] = [];

  if (!rawVisits || rawVisits.length === 0) {
    validationErrors.push('Add at least one customer/site visit before submitting.');
  }

  // First pass: calculate combined daily meal spend across personal + advance for all visits
  const dailyMealTotals: Record<string, { total: number; hasReceipt: boolean; count: number }> = {};
  const dailyMealMaxCapPaise: Record<string, number> = {};
  rawVisits.forEach((visit) => {
    visit.expenses.forEach((exp) => {
      if (exp.category === 'meals' && exp.date) {
        if (!dailyMealTotals[exp.date]) {
          dailyMealTotals[exp.date] = { total: 0, hasReceipt: false, count: 0 };
        }
        dailyMealTotals[exp.date].total = addINR(
          dailyMealTotals[exp.date].total,
          exp.claimedAmount || 0
        );
        dailyMealTotals[exp.date].count += 1;
        if (exp.receipts && exp.receipts.length > 0) {
          dailyMealTotals[exp.date].hasReceipt = true;
        }
        const mealCap = getCategoryCapForEmployee(
          'meals',
          exp.travelScope || visit.travelScope,
          designation,
          settings,
          1
        );
        if (mealCap.hasCap && mealCap.capLimit !== null) {
          dailyMealMaxCapPaise[exp.date] = Math.max(
            dailyMealMaxCapPaise[exp.date] || 0,
            toPaise(mealCap.capLimit)
          );
        }
      }
    });
  });

  // Check combined daily meal receipt rule (> ₹350/day combined across personal + advance)
  Object.entries(dailyMealTotals).forEach(([date, info]) => {
    if (info.total > settings.mealReceiptRequiredAbove && !info.hasReceipt) {
      validationErrors.push(
        `Meal receipts required for ${date}: combined daily meal total is ${formatINR(info.total)} (exceeds ${formatINR(settings.mealReceiptRequiredAbove)}/day limit across personal & advance funds).`
      );
    }
  });

  let totalClaimedPaise = 0;
  let personalClaimedPaise = 0;
  let advanceClaimedPaise = 0;
  let hasExcessClaims = false;
  const dailyMealCumulativePaise: Record<string, number> = {};

  const visits: SiteVisit[] = rawVisits.map((visit, vIdx) => {
    if (!visit.customerName.trim()) {
      validationErrors.push(`Visit #${vIdx + 1}: Customer name is required.`);
    }
    if (!visit.siteLocation.trim()) {
      validationErrors.push(`Visit #${vIdx + 1}: Site location is required.`);
    }
    if (!visit.startDate || !visit.endDate) {
      validationErrors.push(`Visit #${vIdx + 1}: Visit start and end dates are required.`);
    } else if (visit.endDate < visit.startDate) {
      validationErrors.push(`Visit #${vIdx + 1}: End date cannot be earlier than start date.`);
    }
    if (!visit.expenses || visit.expenses.length === 0) {
      validationErrors.push(
        `Visit #${vIdx + 1} (${visit.customerName || 'Untitled'}): Add at least one expense entry.`
      );
    }

    const updatedExpenses: ExpenseEntry[] = visit.expenses.map((exp, eIdx) => {
      const catCfg = settings.categories.find((c) => c.key === exp.category);
      const label = catCfg?.label || exp.category;
      const prefix = `Visit #${vIdx + 1} • Expense #${eIdx + 1} (${label})`;

      if (catCfg && catCfg.enabled === false) {
        validationErrors.push(`${prefix}: Category is disabled in Claims Settings.`);
      }

      let computedAmount = fromPaise(toPaise(exp.claimedAmount || 0));
      let ratePerKm = exp.ratePerKm;

      if (exp.category === 'own_bike') {
        const km = exp.kilometres || 0;
        if (km <= 0) {
          validationErrors.push(`${prefix}: Enter valid total kilometres (> 0).`);
        }
        ratePerKm = settings.ownBikeRatePerKm;
        computedAmount = fromPaise(computeBikeExpensePaise(ratePerKm, km));
      } else {
        if (computedAmount <= 0) {
          validationErrors.push(`${prefix}: Expense amount must be greater than ₹0.`);
        }
        if (PETROL_KEYWORDS_REGEX.test(exp.description || '')) {
          validationErrors.push(
            `${prefix}: Separate petrol/fuel claims are not allowed. Use "Own Bike Travel" (₹${settings.ownBikeRatePerKm.toFixed(2)}/km) instead.`
          );
        }
      }

      if (!exp.date) {
        validationErrors.push(`${prefix}: Expense date is required.`);
      } else if (visit.startDate && visit.endDate && (exp.date < visit.startDate || exp.date > visit.endDate)) {
        validationErrors.push(`${prefix}: Expense date (${exp.date}) must fall within visit dates (${visit.startDate} to ${visit.endDate}).`);
      }

      // Mandatory receipts for public_transport, cab_taxi, lodge_hotel, parking, tolls, other_approved
      if (exp.category !== 'own_bike' && exp.category !== 'meals' && exp.category !== 'site_allowance') {
        const receiptMandatory = catCfg ? catCfg.requiresReceipt : true;
        if (receiptMandatory && (!exp.receipts || exp.receipts.length === 0)) {
          validationErrors.push(`${prefix}: Supporting bill/ticket receipt is mandatory.`);
        }
      }

      // Lodge mandatory stay dates
      let stayNights = 1;
      if (exp.category === 'lodge_hotel') {
        if (!exp.stayCheckInDate || !exp.stayCheckOutDate) {
          validationErrors.push(`${prefix}: Hotel stay check-in and check-out dates are mandatory.`);
        } else if (exp.stayCheckOutDate < exp.stayCheckInDate) {
          validationErrors.push(`${prefix}: Hotel check-out date cannot be before check-in date.`);
        } else if (
          visit.startDate &&
          visit.endDate &&
          (exp.stayCheckInDate < visit.startDate || exp.stayCheckOutDate > visit.endDate)
        ) {
          validationErrors.push(
            `${prefix}: Hotel stay dates must fall within visit dates (${visit.startDate} to ${visit.endDate}).`
          );
        } else {
          stayNights = getDaysBetweenDates(exp.stayCheckInDate, exp.stayCheckOutDate);
        }
      }

      if (exp.paymentSource === 'advance' && !exp.advanceId) {
        validationErrors.push(`${prefix}: Select the assigned Company Advance when payment source is Company Advance.`);
      }

      // Cap comparison (with non-duplicating incremental daily excess for same-day meals)
      const { hasCap, capLimit } = getCategoryCapForEmployee(
        exp.category,
        exp.travelScope || visit.travelScope,
        designation,
        settings,
        stayNights
      );

      const entryPaise = toPaise(computedAmount);
      let isAboveCap = false;
      let excessAmount = 0;
      let capAppliedOut = capLimit ?? undefined;

      if (exp.category === 'meals' && exp.date && dailyMealMaxCapPaise[exp.date] !== undefined) {
        const dayCapPaise = dailyMealMaxCapPaise[exp.date];
        capAppliedOut = fromPaise(dayCapPaise);
        const prevPaise = dailyMealCumulativePaise[exp.date] || 0;
        const nextPaise = prevPaise + entryPaise;
        dailyMealCumulativePaise[exp.date] = nextPaise;

        const prevExcessPaise = Math.max(0, prevPaise - dayCapPaise);
        const nextExcessPaise = Math.max(0, nextPaise - dayCapPaise);
        const incrementalExcessPaise = nextExcessPaise - prevExcessPaise;

        if (incrementalExcessPaise > 0) {
          isAboveCap = true;
          hasExcessClaims = true;
          excessAmount = fromPaise(incrementalExcessPaise);
          if (!exp.excessJustification || !exp.excessJustification.trim()) {
            validationErrors.push(
              `${prefix}: Combined daily meals exceed ${formatINR(capAppliedOut)} cap (${formatINR(excessAmount)} marginal excess). Enter mandatory justification.`
            );
          } else {
            validationWarnings.push(
              `${prefix}: Flagged excess (${formatINR(excessAmount)} above ${formatINR(capAppliedOut)} daily cap) with justification.`
            );
          }
        }
      } else if (hasCap && capLimit !== null) {
        const capPaise = toPaise(capLimit);
        if (entryPaise > capPaise) {
          isAboveCap = true;
          hasExcessClaims = true;
          excessAmount = fromPaise(entryPaise - capPaise);
          if (!exp.excessJustification || !exp.excessJustification.trim()) {
            validationErrors.push(
              `${prefix}: Exceeds ${exp.travelScope || visit.travelScope} cap of ${formatINR(capLimit)}. Enter mandatory justification.`
            );
          } else {
            validationWarnings.push(
              `${prefix}: Flagged excess (${formatINR(excessAmount)} above ${formatINR(capLimit)} cap) with justification.`
            );
          }
        }
      }

      totalClaimedPaise += entryPaise;
      if (exp.paymentSource === 'advance') {
        advanceClaimedPaise += entryPaise;
      } else {
        personalClaimedPaise += entryPaise;
      }

      return {
        ...exp,
        ratePerKm,
        claimedAmount: computedAmount,
        isAboveCap,
        capLimitApplied: capAppliedOut,
        excessAmount,
      };
    });

    return {
      ...visit,
      expenses: updatedExpenses,
    };
  });

  return {
    visits,
    dailyMealTotals,
    totalClaimed: fromPaise(totalClaimedPaise),
    personalClaimed: fromPaise(personalClaimedPaise),
    advanceClaimed: fromPaise(advanceClaimedPaise),
    hasExcessClaims,
    validationErrors,
    validationWarnings,
  };
};
