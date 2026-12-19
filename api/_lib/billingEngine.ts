import { Firestore, Transaction } from 'firebase-admin/firestore';

export type PlanTier = 'startup' | 'growth' | 'business' | 'business_plus' | 'enterprise';
export type PlanEdition = 'standard' | 'standard_plus_claims';
export type BillingCycle = 'monthly' | 'annual';

export type SubscriptionStatus =
  | 'Pending Payment'
  | 'Active'
  | 'Payment Verification Pending'
  | 'Past Due'
  | 'Suspended'
  | 'Cancelled'
  | 'Expired';

export type InvoiceType = 'Initial' | 'Renewal' | 'Upgrade';
export type InvoiceStatus =
  | 'Issued'
  | 'Payment Verification Pending'
  | 'Paid'
  | 'Overdue'
  | 'Superseded'
  | 'Void';

export type PaymentMode = 'NEFT' | 'IMPS' | 'RTGS' | 'UPI' | 'Cheque';

export const VALID_PLAN_TIERS: readonly PlanTier[] = [
  'startup',
  'growth',
  'business',
  'business_plus',
  'enterprise',
] as const;

export const VALID_PLAN_EDITIONS: readonly PlanEdition[] = [
  'standard',
  'standard_plus_claims',
] as const;

export const VALID_PAYMENT_MODES: readonly PaymentMode[] = [
  'NEFT',
  'IMPS',
  'RTGS',
  'UPI',
  'Cheque',
] as const;

export const PLAN_TIER_CATALOG: Record<
  PlanTier,
  { label: string; capacityLabel: string; minEmployees: number; defaultMaxEmployees: number | null; isCustom: boolean }
> = {
  startup: { label: 'Startup', capacityLabel: '0–10', minEmployees: 0, defaultMaxEmployees: 10, isCustom: false },
  growth: { label: 'Growth', capacityLabel: '11–25', minEmployees: 11, defaultMaxEmployees: 25, isCustom: false },
  business: { label: 'Business', capacityLabel: '26–50', minEmployees: 26, defaultMaxEmployees: 50, isCustom: false },
  business_plus: { label: 'Business Plus', capacityLabel: '51–100', minEmployees: 51, defaultMaxEmployees: 100, isCustom: false },
  enterprise: { label: 'Enterprise', capacityLabel: 'Above 100 — Custom pricing', minEmployees: 101, defaultMaxEmployees: null, isCustom: true },
};

export const PLAN_EDITION_LABELS: Record<PlanEdition, { label: string; claimsEnabled: boolean }> = {
  standard: { label: 'Standard', claimsEnabled: false },
  standard_plus_claims: { label: 'Standard + Claims', claimsEnabled: true },
};

export const ANNUAL_DISCOUNT_PERCENT = 10;
export const ONBOARDING_DUE_DAYS = 7;
export const RENEWAL_ADVANCE_DAYS = 7;
export const GRACE_PERIOD_DAYS = 7;
export const REJECTION_RESUBMIT_DAYS = 7;
export const MAX_MANUAL_OVERRIDE_DAYS = 30;

export function makePlanTemplateId(tier: PlanTier, edition: PlanEdition): string {
  return `${tier}__${edition}`;
}

/**
 * Deterministic Half-Up integer division for paise (BigInt-safe, zero float drift).
 */
export function dividePaiseHalfUp(numeratorPaise: number, divisor: number): number {
  if (!Number.isFinite(numeratorPaise) || !Number.isFinite(divisor) || divisor <= 0) {
    throw new Error('Invalid integer division inputs for paise calculation.');
  }
  const num = BigInt(Math.round(numeratorPaise));
  const den = BigInt(Math.round(divisor));
  if (den <= 0n) throw new Error('Divisor must be positive.');
  const sign = num < 0n ? -1n : 1n;
  const absNum = num < 0n ? -num : num;
  const q = absNum / den;
  const r = absNum % den;
  const rounded = r * 2n >= den ? q + 1n : q;
  return Number(sign * rounded);
}

/**
 * Compute base, annual discount (10% before GST), and taxable amount in integer paise.
 */
export function computeSubscriptionLineAmountsPaise(
  monthlyPricePaise: number,
  billingCycle: BillingCycle
): {
  subtotalPaise: number;
  annualDiscountPaise: number;
  taxablePaise: number;
} {
  if (!Number.isSafeInteger(monthlyPricePaise) || monthlyPricePaise <= 0) {
    throw new Error('Contracted monthly price (in paise) must be a positive safe integer.');
  }
  if (billingCycle === 'monthly') {
    return {
      subtotalPaise: monthlyPricePaise,
      annualDiscountPaise: 0,
      taxablePaise: monthlyPricePaise,
    };
  }
  const subtotalPaise = monthlyPricePaise * 12;
  const annualDiscountPaise = dividePaiseHalfUp(subtotalPaise * ANNUAL_DISCOUNT_PERCENT, 100);
  const taxablePaise = subtotalPaise - annualDiscountPaise;
  return { subtotalPaise, annualDiscountPaise, taxablePaise };
}

export interface SupplierBillingConfig {
  legalBusinessName: string;
  registeredAddress: string;
  gstin: string;
  state: string;
  contactEmail: string;
  contactPhone: string;
  invoiceBranding: string;
  gstRatePercent: number; // Configurable, never hardcoded
  gstEnabled: boolean;
}

export interface CustomerBillingDetails {
  legalCompanyName: string;
  billingAddress: string;
  gstin?: string;
  state: string;
  billingContactEmail: string;
}

export function validateSupplierConfigForInvoicing(cfg: any): { ok: true; config: SupplierBillingConfig } | { ok: false; error: string } {
  if (!cfg || typeof cfg !== 'object') {
    return { ok: false, error: 'Supplier billing configuration is missing. Configure legal business details and GST rate before issuing invoices.' };
  }
  const legalBusinessName = String(cfg.legalBusinessName || '').trim();
  const registeredAddress = String(cfg.registeredAddress || '').trim();
  const state = String(cfg.state || '').trim();
  const gstin = String(cfg.gstin || '').trim().toUpperCase();
  const contactEmail = String(cfg.contactEmail || '').trim();
  const contactPhone = String(cfg.contactPhone || '').trim();
  const invoiceBranding = String(cfg.invoiceBranding || 'AtomSI').trim();
  const gstEnabled = Boolean(cfg.gstEnabled);
  const gstRatePercent = Number(cfg.gstRatePercent);

  if (!legalBusinessName || !registeredAddress || !state) {
    return { ok: false, error: 'Supplier legal business name, registered address, and state are required before issuing invoices.' };
  }
  if (!Number.isFinite(gstRatePercent) || gstRatePercent < 0 || gstRatePercent > 50) {
    return { ok: false, error: 'A valid configurable GST rate (0–50%) must be saved in Billing Configuration before issuing invoices.' };
  }
  if (gstEnabled && !gstin) {
    return { ok: false, error: 'Supplier GSTIN is required in Billing Configuration when GST is enabled before issuing invoices.' };
  }
  if (gstEnabled && gstRatePercent <= 0) {
    return { ok: false, error: 'GST is enabled but gstRatePercent is not configured (> 0).' };
  }
  if (gstEnabled && !gstin) {
    return { ok: false, error: 'Supplier GSTIN is required when GST is enabled.' };
  }

  return {
    ok: true,
    config: {
      legalBusinessName,
      registeredAddress,
      gstin,
      state,
      contactEmail,
      contactPhone,
      invoiceBranding,
      gstRatePercent: gstEnabled ? gstRatePercent : 0,
      gstEnabled,
    },
  };
}

export function computeGstBreakdownPaise(params: {
  taxablePaise: number;
  supplierState: string;
  customerState: string;
  gstRatePercent: number;
  gstEnabled: boolean;
}): {
  supplyType: 'intra_state' | 'inter_state' | 'tax_exempt';
  gstRatePercent: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  totalTaxPaise: number;
  totalPayablePaise: number;
} {
  const { taxablePaise, supplierState, customerState, gstRatePercent, gstEnabled } = params;
  if (!Number.isSafeInteger(taxablePaise) || taxablePaise < 0) {
    throw new Error('Taxable amount must be a non-negative integer in paise.');
  }
  const sState = supplierState.trim().toLowerCase();
  const cState = customerState.trim().toLowerCase();
  if (!sState || !cState) {
    throw new Error('Both supplier state and customer state are required to determine GST place-of-supply treatment.');
  }

  if (!gstEnabled || gstRatePercent <= 0) {
    return {
      supplyType: 'tax_exempt',
      gstRatePercent: 0,
      cgstPaise: 0,
      sgstPaise: 0,
      igstPaise: 0,
      totalTaxPaise: 0,
      totalPayablePaise: taxablePaise,
    };
  }

  // Use basis points (rate * 100) so fractional rates like 18 or 12.5 stay exact in integer math
  const rateBps = Math.round(gstRatePercent * 100);
  const totalTaxPaise = dividePaiseHalfUp(taxablePaise * rateBps, 10000);

  if (sState === cState) {
    // Intra-state: CGST + SGST; guarantee cgst + sgst === totalTaxPaise deterministically
    const cgstPaise = Math.floor(totalTaxPaise / 2);
    const sgstPaise = totalTaxPaise - cgstPaise;
    return {
      supplyType: 'intra_state',
      gstRatePercent,
      cgstPaise,
      sgstPaise,
      igstPaise: 0,
      totalTaxPaise,
      totalPayablePaise: taxablePaise + totalTaxPaise,
    };
  }

  return {
    supplyType: 'inter_state',
    gstRatePercent,
    cgstPaise: 0,
    sgstPaise: 0,
    igstPaise: totalTaxPaise,
    totalTaxPaise,
    totalPayablePaise: taxablePaise + totalTaxPaise,
  };
}

/**
 * Calendar-day proration for mid-cycle upgrades:
 * Upgrade charge = (price difference * remaining days) / actual total days in billing period
 */
export function computeUpgradeProrationPaise(params: {
  oldPeriodTaxablePaise: number;
  newPeriodTaxablePaise: number;
  remainingDays: number;
  totalPeriodDays: number;
}): number {
  const { oldPeriodTaxablePaise, newPeriodTaxablePaise, remainingDays, totalPeriodDays } = params;
  if (totalPeriodDays <= 0 || remainingDays <= 0) {
    throw new Error('Billing period days and remaining days must be positive.');
  }
  const diff = newPeriodTaxablePaise - oldPeriodTaxablePaise;
  if (diff <= 0) {
    throw new Error('Upgrade requires a higher contracted price than the current plan.');
  }
  const clampedRemaining = Math.min(remainingDays, totalPeriodDays);
  return dividePaiseHalfUp(diff * clampedRemaining, totalPeriodDays);
}

// ---------------------------------------------------------------------------
// IST Date & Month-End Anchor Helpers (Asia/Kolkata)
// ---------------------------------------------------------------------------

export function getIstTodayDateString(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

function parseIsoDateParts(iso: string): { year: number; month: number; day: number } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
  if (!m) throw new Error(`Invalid ISO date "${iso}". Expected YYYY-MM-DD.`);
  return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
}

function formatIsoDateParts(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function daysInMonthUtc(year: number, month1To12: number): number {
  return new Date(Date.UTC(year, month1To12, 0)).getUTCDate();
}

/**
 * Preserves the original billing-day anchor across month-end and leap years.
 * Example: anchorDay=31 from 2026-01-31 +1 month -> 2026-02-28; +2 months -> 2026-03-31;
 * leap year 2028-01-31 +1 month -> 2028-02-29.
 */
export function addMonthsAnchored(baseIsoDate: string, monthsToAdd: number, anchorDay?: number): string {
  const { year, month, day } = parseIsoDateParts(baseIsoDate);
  const targetAnchor = anchorDay && anchorDay >= 1 && anchorDay <= 31 ? anchorDay : day;
  const totalMonths = year * 12 + (month - 1) + monthsToAdd;
  const nextYear = Math.floor(totalMonths / 12);
  const nextMonth = (totalMonths % 12) + 1;
  const maxDay = daysInMonthUtc(nextYear, nextMonth);
  const nextDay = Math.min(targetAnchor, maxDay);
  return formatIsoDateParts(nextYear, nextMonth, nextDay);
}

export function addCalendarDaysIso(isoDate: string, days: number): string {
  const { year, month, day } = parseIsoDateParts(isoDate);
  const dt = new Date(Date.UTC(year, month - 1, day + days));
  return formatIsoDateParts(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

export function diffCalendarDaysIso(fromIso: string, toIso: string): number {
  const a = parseIsoDateParts(fromIso);
  const b = parseIsoDateParts(toIso);
  const msA = Date.UTC(a.year, a.month - 1, a.day);
  const msB = Date.UTC(b.year, b.month - 1, b.day);
  return Math.round((msB - msA) / (24 * 60 * 60 * 1000));
}

/**
 * Indian Financial Year (April 1 – March 31):
 * 2026-04-01 -> "2026-27", 2026-03-31 -> "2025-26".
 */
export function getIndianFinancialYear(isoDate: string): string {
  const { year, month } = parseIsoDateParts(isoDate);
  const fyStart = month >= 4 ? year : year - 1;
  const fyEndShort = String((fyStart + 1) % 100).padStart(2, '0');
  return `${fyStart}-${fyEndShort}`;
}

export function formatInvoiceNumber(fy: string, sequence: number): string {
  return `ATOMSI/${fy}/${String(sequence).padStart(6, '0')}`;
}

/**
 * Allocates the next globally unique sequential invoice number atomically inside an existing Firestore transaction.
 */
export async function allocateInvoiceNumberInTx(
  tx: Transaction,
  db: Firestore,
  invoiceIsoDate: string
): Promise<{ invoiceNumber: string; financialYear: string; sequence: number }> {
  const fy = getIndianFinancialYear(invoiceIsoDate);
  const counterRef = db.doc(`companies/PLATFORM/invoice_counters/${fy}`);
  const snap = await tx.get(counterRef);
  const prevSeq = snap.exists ? Number(snap.data()?.lastSequence || 0) : 0;
  const nextSeq = prevSeq + 1;
  tx.set(
    counterRef,
    {
      financialYear: fy,
      lastSequence: nextSeq,
      updatedAt: new Date().toISOString(),
    },
    { merge: true }
  );
  return {
    invoiceNumber: formatInvoiceNumber(fy, nextSeq),
    financialYear: fy,
    sequence: nextSeq,
  };
}

// ---------------------------------------------------------------------------
// Authoritative Subscription Employee Counting
// ---------------------------------------------------------------------------

const EXCLUDED_EMPLOYEE_STATUSES = new Set(['inactive', 'resigned', 'terminated', 'relieved']);

export function isCountedSubscriptionEmployee(emp: Record<string, any> | null | undefined): boolean {
  if (!emp || typeof emp !== 'object') return false;
  const role = String(emp.role || '').trim().toLowerCase();
  if (role !== 'employee' && role !== 'manager') return false;
  const status = String(emp.status || 'Active').trim().toLowerCase();
  if (EXCLUDED_EMPLOYEE_STATUSES.has(status)) return false;
  return true;
}

export async function countActiveSubscriptionEmployees(
  db: Firestore,
  companyId: string
): Promise<number> {
  const snap = await db.collection(`companies/${companyId}/employees`).get();
  let count = 0;
  for (const d of snap.docs) {
    if (isCountedSubscriptionEmployee(d.data())) {
      count += 1;
    }
  }
  return count;
}

export function computeEmployeeUsage(activeCount: number, maxLimit: number | null | undefined): {
  activeCount: number;
  maxLimit: number | null;
  remainingSlots: number | null;
  usagePercent: number;
  warningLevel: 'none' | 'warning_80' | 'blocked_100';
} {
  if (typeof maxLimit !== 'number' || !Number.isFinite(maxLimit) || maxLimit <= 0) {
    return {
      activeCount,
      maxLimit: null,
      remainingSlots: null,
      usagePercent: 0,
      warningLevel: 'none',
    };
  }
  const safeActive = Math.max(0, Math.round(activeCount));
  const safeMax = Math.round(maxLimit);
  const remainingSlots = Math.max(0, safeMax - safeActive);
  const usagePercent = Math.min(999, Math.round((safeActive / safeMax) * 1000) / 10);
  const warningLevel =
    safeActive >= safeMax
      ? 'blocked_100'
      : safeActive >= safeMax * 0.8
      ? 'warning_80'
      : 'none';
  return { activeCount: safeActive, maxLimit: safeMax, remainingSlots, usagePercent, warningLevel };
}
