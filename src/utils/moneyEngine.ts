/**
 * Phase 1D.1 Authoritative Decimal-Safe Money Engine.
 *
 * Confirmed MSIR Policies:
 * - Storage (Phase 1D.2): Integer *Paise fields authoritative (dual storage).
 * - Rounding Standard: Round Half Up (half away from zero on magnitude for negative offsets).
 * - Comp Off Payouts: Aggregate rounding `(grossPaise * count) / 30` with deterministic
 *   remainder allocation (`earnedDate ASC, id ASC`) so credit payouts sum exactly to payout total.
 *
 * Pure ES module with zero DOM or Node-only dependencies so both Vite frontend (`src/`)
 * and NodeNext serverless handlers (`api/`) share one identical source of truth.
 */

export const MONEY_PRECISION_VERSION = 1;
export const MAX_SINGLE_MONEY_PAISE = 10_000_000_000; // ₹10,00,00,000 safety ceiling (fits safely in JS integer)

function parseDecimalToScaledIntInternal(
  input: string | number,
  scaleDigits: number
): { ok: true; value: number } | { ok: false; error: string } {
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) {
      return { ok: false, error: 'Amount must be a finite number.' };
    }
    if (Object.is(input, -0) || input === 0) {
      return { ok: true, value: 0 };
    }
  } else if (typeof input !== 'string') {
    return { ok: false, error: 'Amount must be a finite number or numeric string.' };
  }

  const raw = (typeof input === 'number' ? String(input) : input).trim();
  if (!raw) {
    return { ok: false, error: 'Amount cannot be empty.' };
  }

  const match = raw.match(/^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/);
  if (!match) {
    return { ok: false, error: `Invalid numeric amount "${raw}".` };
  }

  const sign = match[1] === '-' ? -1 : 1;
  const intPart = match[2] ?? '';
  const fracPart = match[3] ?? match[4] ?? '';
  const exp = match[5] ? parseInt(match[5], 10) : 0;
  if (!Number.isFinite(exp)) {
    return { ok: false, error: 'Invalid exponent in numeric amount.' };
  }

  // Build pure digit string and decimal point position using shifts only (no float * 100)
  let digits = (intPart + fracPart).replace(/^0+/, '');
  if (!digits) {
    return { ok: true, value: 0 };
  }

  // Decimal exponent relative to the end of `digits`:
  // value = sign * digits * 10^(exp - fracPart.length + scaleDigits)
  const netShift = exp - fracPart.length + scaleDigits;

  let scaledAbsBig: bigint;
  if (netShift >= 0) {
    // Number.MAX_SAFE_INTEGER (9_007_199_254_740_991) has 16 digits; >=17 digits always exceeds it
    if (digits.length + netShift > 16) {
      return { ok: false, error: 'Amount exceeds safe integer range.' };
    }
    scaledAbsBig = BigInt(digits + '0'.repeat(netShift));
  } else {
    const dropDigits = -netShift;
    if (dropDigits > digits.length) {
      // All kept digits are zero; check if first dropped digit exists and rounds half up
      const padLeadingZeros = dropDigits - digits.length;
      const firstDropped = padLeadingZeros === 0 ? digits[0] : '0';
      scaledAbsBig = firstDropped >= '5' ? 1n : 0n;
    } else {
      const keepLen = digits.length - dropDigits;
      const keptStr = keepLen > 0 ? digits.slice(0, keepLen) : '0';
      const firstDropped = digits[keepLen];
      scaledAbsBig = BigInt(keptStr) + (firstDropped >= '5' ? 1n : 0n);
    }
  }

  const maxSafeBig = BigInt(Number.MAX_SAFE_INTEGER);
  if (scaledAbsBig > maxSafeBig) {
    return { ok: false, error: 'Amount exceeds safe integer range.' };
  }

  const scaledInt = Number(scaledAbsBig) * sign;
  return { ok: true, value: scaledInt === 0 ? 0 : scaledInt };
}

/**
 * Counts effective fractional decimal places after accounting for scientific exponent,
 * returning true if non-zero digits exist beyond `maxDecimals` fractional places.
 */
function exceedsDecimalPlaces(raw: string, maxDecimals: number): boolean {
  const match = raw.match(/^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/);
  if (!match) return true;
  const intPart = match[2] ?? '';
  const fracPart = match[3] ?? match[4] ?? '';
  const exp = match[5] ? parseInt(match[5], 10) : 0;
  if (!Number.isFinite(exp)) return true;

  // Value = digits * 10^(exp - fracPart.length)
  const rawDigits = intPart + fracPart;
  const trimmedTrailing = rawDigits.replace(/0+$/, '');
  if (!trimmedTrailing) return false; // numeric zero

  const droppedTrailingZeros = rawDigits.length - trimmedTrailing.length;
  const effectiveExp = exp - fracPart.length + droppedTrailingZeros;
  // Minimum decimal places needed to represent value cleanly: max(0, -effectiveExp)
  return -effectiveExp > maxDecimals;
}

export interface ExactMoneyInputOptions {
  allowNegative?: boolean;
  allowZero?: boolean;
  maxPaise?: number;
  maxDecimalPlaces?: number;
  fieldName?: string;
}

/**
 * Strict API/form input validator for monetary amounts.
 * By default rejects >2 decimal places, negatives, NaN, Infinity, non-numeric strings/types,
 * huge exponents, and values above `MAX_SINGLE_MONEY_PAISE` without silent rounding.
 */
export function tryParseExactInputPaise(
  input: unknown,
  options: ExactMoneyInputOptions = {}
): { ok: true; paise: number } | { ok: false; error: string } {
  const {
    allowNegative = false,
    allowZero = true,
    maxPaise = MAX_SINGLE_MONEY_PAISE,
    maxDecimalPlaces = 2,
    fieldName = 'Amount',
  } = options;

  if (typeof input !== 'number' && typeof input !== 'string') {
    return { ok: false, error: `${fieldName} must be a finite number or numeric string.` };
  }
  if (typeof input === 'number' && !Number.isFinite(input)) {
    return { ok: false, error: `${fieldName} must be a finite number.` };
  }

  const raw = (typeof input === 'number' ? String(input) : input).trim();
  if (!raw) {
    return { ok: false, error: `${fieldName} is required.` };
  }

  const parsed = parseDecimalToScaledIntInternal(raw, 2);
  if (!parsed.ok) {
    return { ok: false, error: `${fieldName}: ${parsed.error}` };
  }

  if (maxDecimalPlaces !== undefined && exceedsDecimalPlaces(raw, maxDecimalPlaces)) {
    return {
      ok: false,
      error: `${fieldName} must have at most ${maxDecimalPlaces} decimal place(s).`,
    };
  }

  const paise = parsed.value;
  if (!allowNegative && paise < 0) {
    return { ok: false, error: `${fieldName} cannot be negative.` };
  }
  if (!allowZero && paise === 0) {
    return { ok: false, error: `${fieldName} must be greater than ₹0.00.` };
  }
  if (Math.abs(paise) > maxPaise) {
    return {
      ok: false,
      error: `${fieldName} exceeds maximum allowed limit (${formatPaiseAsINR(maxPaise)}).`,
    };
  }

  return { ok: true, paise };
}

export interface MoneyMismatchDiagnostic {
  paiseKey: string;
  legacyKey: string;
  paiseValue: number;
  legacyRupeeValue: unknown;
  legacyAsPaise: number | null;
  deltaPaise: number | null;
  source: 'paise_authoritative';
  contextLabel?: string;
  message: string;
}

export type DualMoneyInspectionResult =
  | {
      ok: true;
      status: 'missing' | 'paise_only' | 'legacy_only' | 'matched' | 'mismatch';
      paise: number | undefined;
      mismatch?: MoneyMismatchDiagnostic;
    }
  | {
      ok: false;
      invalidField: 'paise' | 'legacy';
      error: string;
    };

export interface DualMoneyReadOptions {
  contextLabel?: string;
  maxPaise?: number;
  strictOnMismatch?: boolean;
  suppressConsoleWarn?: boolean;
  onMismatch?: (diagnostic: MoneyMismatchDiagnostic) => void;
  defaultPaise?: number;
}

/**
 * Inspects a dual-storage record cleanly without throwing.
 * Integer *Paise fields are authoritative whenever present; conflicts with legacy
 * rupee fields produce an explicit diagnostic and are never silently reconciled.
 */
export function inspectDualMoneyField(
  record: Record<string, any> | null | undefined,
  paiseKey: string,
  legacyRupeeKey: string,
  options: Pick<DualMoneyReadOptions, 'contextLabel' | 'maxPaise'> = {}
): DualMoneyInspectionResult {
  if (!record || typeof record !== 'object') {
    return { ok: true, status: 'missing', paise: undefined };
  }

  const maxLimit = options.maxPaise ?? Number.MAX_SAFE_INTEGER;
  const ctxPrefix = options.contextLabel ? `[${options.contextLabel}] ` : '';
  const rawPaise = record[paiseKey];
  const rawLegacy = record[legacyRupeeKey];
  const hasPaise = rawPaise !== undefined && rawPaise !== null;
  const hasLegacy = rawLegacy !== undefined && rawLegacy !== null;

  if (hasPaise) {
    if (typeof rawPaise !== 'number' || !Number.isSafeInteger(rawPaise)) {
      return {
        ok: false,
        invalidField: 'paise',
        error: `${ctxPrefix}Invalid integer paise value in "${paiseKey}" (${String(rawPaise)}).`,
      };
    }
    if (Math.abs(rawPaise) > maxLimit) {
      return {
        ok: false,
        invalidField: 'paise',
        error: `${ctxPrefix}Integer paise value in "${paiseKey}" (${rawPaise}) exceeds safe limit (${maxLimit}).`,
      };
    }

    const paiseVal = rawPaise === 0 ? 0 : rawPaise;

    if (hasLegacy) {
      const legacyCheck =
        typeof rawLegacy === 'number' || typeof rawLegacy === 'string'
          ? parseDecimalToScaledIntInternal(rawLegacy, 2)
          : { ok: false as const, error: 'Non-numeric legacy value.' };

      if (!legacyCheck.ok || legacyCheck.value !== paiseVal) {
        const legacyAsPaise = legacyCheck.ok ? legacyCheck.value : null;
        const deltaPaise = legacyAsPaise !== null ? paiseVal - legacyAsPaise : null;
        const diagnostic: MoneyMismatchDiagnostic = {
          paiseKey,
          legacyKey: legacyRupeeKey,
          paiseValue: paiseVal,
          legacyRupeeValue: rawLegacy,
          legacyAsPaise,
          deltaPaise,
          source: 'paise_authoritative',
          ...(options.contextLabel ? { contextLabel: options.contextLabel } : {}),
          message:
            `${ctxPrefix}Dual money mismatch on "${paiseKey}" (${paiseVal} paise) vs ` +
            `"${legacyRupeeKey}" (${String(rawLegacy)}` +
            `${legacyAsPaise !== null ? ` = ${legacyAsPaise} paise` : ' = invalid'}). ` +
            `Using authoritative "${paiseKey}".`,
        };
        return {
          ok: true,
          status: 'mismatch',
          paise: paiseVal,
          mismatch: diagnostic,
        };
      }
      return { ok: true, status: 'matched', paise: paiseVal };
    }

    return { ok: true, status: 'paise_only', paise: paiseVal };
  }

  if (hasLegacy) {
    if (typeof rawLegacy !== 'number' && typeof rawLegacy !== 'string') {
      return {
        ok: false,
        invalidField: 'legacy',
        error: `${ctxPrefix}Invalid legacy rupee value in "${legacyRupeeKey}".`,
      };
    }
    const parsedLegacy = parseDecimalToScaledIntInternal(rawLegacy, 2);
    if (!parsedLegacy.ok) {
      return {
        ok: false,
        invalidField: 'legacy',
        error: `${ctxPrefix}Invalid legacy rupee value in "${legacyRupeeKey}": ${parsedLegacy.error}`,
      };
    }
    if (Math.abs(parsedLegacy.value) > maxLimit) {
      return {
        ok: false,
        invalidField: 'legacy',
        error: `${ctxPrefix}Legacy rupee value in "${legacyRupeeKey}" exceeds safe integer limit.`,
      };
    }
    return {
      ok: true,
      status: 'legacy_only',
      paise: parsedLegacy.value,
    };
  }

  return { ok: true, status: 'missing', paise: undefined };
}

/**
 * Dual-read helper for optional monetary fields (e.g. grossSalary, approvedAmount, capLimitApplied).
 * Integer *Paise is strictly authoritative; emits diagnostics on mismatch and throws on corrupt values
 * or when `strictOnMismatch` is enabled.
 */
export function readOptionalMoneyPaise(
  record: Record<string, any> | null | undefined,
  paiseKey: string,
  legacyRupeeKey: string,
  options: Omit<DualMoneyReadOptions, 'defaultPaise'> = {}
): number | undefined {
  const inspected = inspectDualMoneyField(record, paiseKey, legacyRupeeKey, options);
  if (!inspected.ok) {
    throw new Error(inspected.error);
  }
  if (inspected.status === 'mismatch' && inspected.mismatch) {
    options.onMismatch?.(inspected.mismatch);
    if (!options.suppressConsoleWarn) {
      console.warn('[MoneyEngine Mismatch]', inspected.mismatch.message);
    }
    if (options.strictOnMismatch) {
      throw new Error(inspected.mismatch.message);
    }
  }
  return inspected.paise;
}

/**
 * Dual-read helper for required monetary fields (defaults to `options.defaultPaise ?? 0` only when both fields are missing/null).
 */
export function readMoneyPaise(
  record: Record<string, any> | null | undefined,
  paiseKey: string,
  legacyRupeeKey: string,
  options: DualMoneyReadOptions = {}
): number {
  const val = readOptionalMoneyPaise(record, paiseKey, legacyRupeeKey, options);
  return val !== undefined ? val : options.defaultPaise ?? 0;
}

/**
 * UI-safe dual-read helper for optional monetary fields: behaves like `readOptionalMoneyPaise`
 * (integer *Paise authoritative, warns & invokes `onMismatch` on discrepancy), but degrades safely
 * to `undefined` with a warning instead of throwing if a stored document contains corrupt values.
 */
export function safeReadOptionalMoneyPaise(
  record: Record<string, any> | null | undefined,
  paiseKey: string,
  legacyRupeeKey: string,
  options: Omit<DualMoneyReadOptions, 'defaultPaise' | 'strictOnMismatch'> = {}
): number | undefined {
  const inspected = inspectDualMoneyField(record, paiseKey, legacyRupeeKey, options);
  if (!inspected.ok) {
    if (!options.suppressConsoleWarn) {
      console.warn('[MoneyEngine Corrupt]', inspected.error);
    }
    return undefined;
  }
  if (inspected.status === 'mismatch' && inspected.mismatch) {
    options.onMismatch?.(inspected.mismatch);
    if (!options.suppressConsoleWarn) {
      console.warn('[MoneyEngine Mismatch]', inspected.mismatch.message);
    }
  }
  return inspected.paise;
}

/**
 * UI-safe dual-read helper for required monetary fields (defaults to `options.defaultPaise ?? 0`).
 */
export function safeReadMoneyPaise(
  record: Record<string, any> | null | undefined,
  paiseKey: string,
  legacyRupeeKey: string,
  options: Omit<DualMoneyReadOptions, 'strictOnMismatch'> = {}
): number {
  const val = safeReadOptionalMoneyPaise(record, paiseKey, legacyRupeeKey, options);
  return val !== undefined ? val : options.defaultPaise ?? 0;
}

/**
 * Validates incoming API request dual inputs (`paiseInput` and/or `rupeeInput`).
 * Never silently reconciles conflicting inputs — returns `{ ok: false }` if both are supplied and disagree.
 */
export function validateDualMoneyInput(
  paiseInput: unknown,
  rupeeInput: unknown,
  options: ExactMoneyInputOptions & { paiseFieldName?: string } = {}
):
  | { ok: true; provided: boolean; paise: number | undefined }
  | { ok: false; error: string } {
  const hasPaise = paiseInput !== undefined && paiseInput !== null;
  const hasRupee = rupeeInput !== undefined && rupeeInput !== null && rupeeInput !== '';
  const {
    allowNegative = false,
    allowZero = true,
    maxPaise = MAX_SINGLE_MONEY_PAISE,
    fieldName = 'Amount',
    paiseFieldName = `${fieldName}Paise`,
  } = options;

  if (!hasPaise && !hasRupee) {
    return { ok: true, provided: false, paise: undefined };
  }

  let parsedPaise: number | undefined;
  if (hasPaise) {
    if (typeof paiseInput !== 'number' || !Number.isSafeInteger(paiseInput)) {
      return { ok: false, error: `${paiseFieldName} must be an integer paise value.` };
    }
    if (!allowNegative && paiseInput < 0) {
      return { ok: false, error: `${paiseFieldName} cannot be negative.` };
    }
    if (!allowZero && paiseInput === 0) {
      return { ok: false, error: `${paiseFieldName} must be greater than 0 paise.` };
    }
    if (Math.abs(paiseInput) > maxPaise) {
      return { ok: false, error: `${paiseFieldName} exceeds maximum allowed paise ceiling.` };
    }
    parsedPaise = paiseInput === 0 ? 0 : paiseInput;
  }

  let parsedRupeePaise: number | undefined;
  if (hasRupee) {
    const res = tryParseExactInputPaise(rupeeInput, options);
    if (!res.ok) {
      return res;
    }
    parsedRupeePaise = res.paise;
  }

  if (parsedPaise !== undefined && parsedRupeePaise !== undefined && parsedPaise !== parsedRupeePaise) {
    return {
      ok: false,
      error: `Conflicting money inputs: "${paiseFieldName}" (${parsedPaise} paise) does not match "${fieldName}" (${String(rupeeInput)} = ${parsedRupeePaise} paise).`,
    };
  }

  return {
    ok: true,
    provided: true,
    paise: parsedPaise !== undefined ? parsedPaise : parsedRupeePaise,
  };
}

/**
 * Strictly parses a rupee number or numeric string into integer paise using Round Half Up.
 */
export function tryParseRupeesToPaise(
  input: unknown
): { ok: true; paise: number } | { ok: false; error: string } {
  if (typeof input !== 'number' && typeof input !== 'string') {
    return { ok: false, error: 'Amount must be numeric.' };
  }
  const parsed = parseDecimalToScaledIntInternal(input, 2);
  if (!parsed.ok) return parsed;
  if (Math.abs(parsed.value) > MAX_SINGLE_MONEY_PAISE) {
    return { ok: false, error: 'Amount exceeds allowed currency ceiling.' };
  }
  return { ok: true, paise: parsed.value };
}

/**
 * Converts rupees (`number | string`) to integer paise using decimal-string Round Half Up
 * so IEEE-754 drift (e.g. `1.005 * 100 === 100.49999999999999`) cannot misround.
 * Returns `0` for non-finite/invalid inputs for backward-compatible defensive callers.
 */
export const toPaise = (amountInRupees: number | string): number => {
  const parsed = tryParseRupeesToPaise(amountInRupees);
  return parsed.ok ? parsed.paise : 0;
};

/**
 * Converts integer paise back to rupee display/compat float cleanly.
 */
export const fromPaise = (paise: number): number => {
  if (!Number.isFinite(paise)) return 0;
  const rounded = Math.round(paise);
  return rounded === 0 ? 0 : rounded / 100;
};

export const roundINR = (amount: number | string): number => {
  return fromPaise(toPaise(amount));
};

export const sumPaise = (paiseValues: ReadonlyArray<number>): number => {
  let total = 0;
  for (const p of paiseValues) {
    if (Number.isFinite(p)) {
      total += Math.round(p);
    }
  }
  return total;
};

export const addINR = (...amounts: Array<number | string>): number => {
  const totalPaise = amounts.reduce<number>((sum, val) => sum + toPaise(val || 0), 0);
  return fromPaise(totalPaise);
};

export const subtractINR = (a: number | string, b: number | string): number => {
  return fromPaise(toPaise(a || 0) - toPaise(b || 0));
};

/**
 * Exact integer division with Round Half Up (half away from zero).
 * Uses BigInt arithmetic so large multiplications (e.g. `grossPaise * credits`) never drift.
 */
export function dividePaiseHalfUp(numeratorPaise: number, divisor: number): number {
  if (!Number.isFinite(numeratorPaise) || !Number.isFinite(divisor) || divisor === 0) {
    return 0;
  }
  const numInt = Math.trunc(Math.round(numeratorPaise));
  const divInt = Math.trunc(Math.round(divisor));
  if (divInt === 0 || numInt === 0) return 0;

  const sign = (numInt < 0 ? -1 : 1) * (divInt < 0 ? -1 : 1);
  const absNum = BigInt(Math.abs(numInt));
  const absDiv = BigInt(Math.abs(divInt));

  const q = absNum / absDiv;
  const rem = absNum % absDiv;
  const roundedAbs = rem * 2n >= absDiv ? q + 1n : q;
  const out = Number(roundedAbs) * sign;
  return out === 0 ? 0 : out;
}

/**
 * Computes `roundHalfUp(rateInRupees * quantity)` deterministically in integer space.
 * Scales `quantity` to 10^-6 fixed-point integer before multiplying by `ratePaise`.
 */
export function multiplyRatePaiseByQuantity(ratePaise: number, quantity: number | string): number {
  if (!Number.isFinite(ratePaise)) return 0;
  const parsedQty = parseDecimalToScaledIntInternal(quantity, 6);
  if (!parsedQty.ok || parsedQty.value === 0) return 0;

  const rBig = BigInt(Math.round(ratePaise));
  const qBig = BigInt(parsedQty.value);
  const prod = rBig * qBig;
  const sign = prod < 0n ? -1 : 1;
  const absProd = prod < 0n ? -prod : prod;
  const scale = 1_000_000n;
  const q = absProd / scale;
  const rem = absProd % scale;
  const rounded = rem * 2n >= scale ? q + 1n : q;
  const res = Number(rounded) * sign;
  return res === 0 ? 0 : res;
}

export const multiplyINR = (rate: number | string, quantity: number | string): number => {
  const ratePaise = toPaise(rate);
  return fromPaise(multiplyRatePaiseByQuantity(ratePaise, quantity));
};

/**
 * Authoritative Own-Bike mileage reimbursement calculation in integer paise.
 * Scales distance cleanly to milli-kilometres (`10^-3 km`, Round Half Up) before multiplying by ratePaise.
 */
export function computeBikeExpensePaise(
  ratePerKm: number | string,
  kilometres: number | string
): number {
  const ratePaise = toPaise(ratePerKm);
  if (ratePaise <= 0) return 0;
  const parsedKmMilli = parseDecimalToScaledIntInternal(kilometres, 3);
  if (!parsedKmMilli.ok || parsedKmMilli.value <= 0) return 0;

  const prod = BigInt(ratePaise) * BigInt(parsedKmMilli.value);
  const scale = 1000n;
  const q = prod / scale;
  const rem = prod % scale;
  return Number(rem * 2n >= scale ? q + 1n : q);
}

export interface CompOffPayoutAllocation {
  totalPayoutPaise: number;
  nominalPerDayPaise: number;
  basePerCreditPaise: number;
  remainderPaise: number;
  perCreditPaiseList: number[];
}

/**
 * Approved MSIR Comp Off Policy (Phase 1D.1):
 * Aggregate rounding `(grossPaise * creditCount) / 30` with Round Half Up,
 * then deterministic remainder allocation (+1 paisa to earliest credits in sorted order
 * `earnedDate ASC, id ASC`) so the sum of credit `paidAmount` strictly equals `totalPayoutPaise`.
 */
export function allocateCompOffPayoutPaise(
  grossPaise: number,
  creditCount: number
): CompOffPayoutAllocation {
  const safeGross = Math.max(0, Math.round(Number(grossPaise) || 0));
  const safeCount = Math.max(0, Math.trunc(Number(creditCount) || 0));
  if (safeGross <= 0 || safeCount <= 0) {
    return {
      totalPayoutPaise: 0,
      nominalPerDayPaise: 0,
      basePerCreditPaise: 0,
      remainderPaise: 0,
      perCreditPaiseList: [],
    };
  }

  const numeratorBig = BigInt(safeGross) * BigInt(safeCount);
  const divisor = 30n;
  const q = numeratorBig / divisor;
  const rem = numeratorBig % divisor;
  const totalPayoutPaise = Number(rem * 2n >= divisor ? q + 1n : q);

  const nominalPerDayPaise = dividePaiseHalfUp(safeGross, 30);
  const basePerCreditPaise = Math.floor(totalPayoutPaise / safeCount);
  const remainderPaise = totalPayoutPaise % safeCount;

  const perCreditPaiseList: number[] = [];
  for (let i = 0; i < safeCount; i++) {
    perCreditPaiseList.push(basePerCreditPaise + (i < remainderPaise ? 1 : 0));
  }

  return {
    totalPayoutPaise,
    nominalPerDayPaise,
    basePerCreditPaise,
    remainderPaise,
    perCreditPaiseList,
  };
}

export const formatPaiseAsINR = (paise: number): string => {
  const safeRupees = fromPaise(paise || 0);
  return `₹${safeRupees.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
};

export const formatINR = (amount: number): string => {
  return formatPaiseAsINR(toPaise(amount || 0));
};
