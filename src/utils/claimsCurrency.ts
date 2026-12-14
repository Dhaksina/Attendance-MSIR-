/**
 * Re-exports from the authoritative decimal-safe money engine (`moneyEngine.ts`).
 */
export {
  MAX_SINGLE_MONEY_PAISE,
  MONEY_PRECISION_VERSION,
  toPaise,
  tryParseRupeesToPaise,
  tryParseExactInputPaise,
  validateDualMoneyInput,
  inspectDualMoneyField,
  readOptionalMoneyPaise,
  readMoneyPaise,
  safeReadOptionalMoneyPaise,
  safeReadMoneyPaise,
  fromPaise,
  roundINR,
  sumPaise,
  addINR,
  subtractINR,
  dividePaiseHalfUp,
  multiplyRatePaiseByQuantity,
  multiplyINR,
  computeBikeExpensePaise,
  allocateCompOffPayoutPaise,
  formatPaiseAsINR,
  formatINR,
} from './moneyEngine';
export type {
  CompOffPayoutAllocation,
  DualMoneyInspectionResult,
  DualMoneyReadOptions,
  ExactMoneyInputOptions,
  MoneyMismatchDiagnostic,
} from './moneyEngine';
