import type { Firestore, Transaction, DocumentReference, DocumentSnapshot, QuerySnapshot } from 'firebase-admin/firestore';
import {
  computeBikeExpensePaise,
  fromPaise,
  toPaise,
} from '../../src/utils/moneyEngine.js';
import { getStorage } from 'firebase-admin/storage';
import {
  appendAuditLogInTx,
  getAdminApp,
  isEmulatorMode,
  resolveAdminProjectId,
} from '../_lib/firebaseAdmin.js';

export type ExpenseCategoryKey =
  | 'public_transport'
  | 'cab_taxi'
  | 'own_bike'
  | 'lodge_hotel'
  | 'site_allowance'
  | 'meals'
  | 'parking'
  | 'tolls'
  | 'other_approved';

export type TravelScope = 'Local' | 'Outstation';
export type PaymentSource = 'personal' | 'advance';
export type ClaimAction = 'draft' | 'submit' | 'resubmit';

export const MANUAL_CATEGORY_KEYS = new Set<ExpenseCategoryKey>([
  'public_transport',
  'cab_taxi',
  'own_bike',
  'lodge_hotel',
  'meals',
  'parking',
  'tolls',
  'other_approved',
]);

export const MAX_RECEIPT_BYTES = 5 * 1024 * 1024;
export const MAX_SINGLE_EXPENSE_PAISE = 100_000_000; // ₹10,00,000 safety ceiling per entry
export const ALLOWED_RECEIPT_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'application/pdf',
]);
const ALLOWED_RECEIPT_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.pdf']);
const PETROL_KEYWORDS_REGEX = /\b(petrol|fuel|gasoline|diesel)\b/i;

export {
  computeBikeExpensePaise,
  fromPaise,
  inspectDualMoneyField,
  readMoneyPaise,
  readOptionalMoneyPaise,
  toPaise,
  tryParseExactInputPaise,
  tryParseRupeesToPaise,
  validateDualMoneyInput,
} from '../../src/utils/moneyEngine.js';

export function stripUndefinedDeep<T>(val: T): T {
  if (Array.isArray(val)) {
    return val.map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  if (val !== null && typeof val === 'object' && !(val instanceof Date)) {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val as Record<string, any>)) {
      if (v !== undefined) {
        out[k] = stripUndefinedDeep(v);
      }
    }
    return out as T;
  }
  return val;
}

export function recomputeClaimTotalsPaise(
  visits: Array<{ expenses?: Array<Record<string, any>> }>,
  siteAllowance?: Record<string, any> | null
): {
  visitsClaimedPaise: number;
  expensesApprovedPaise: number;
  personalClaimedPaise: number;
  advanceClaimedPaise: number;
  personalApprovedPaise: number;
  advanceApprovedPaise: number;
  grossApprovedPaise: number;
  allowanceGeneratedPaise: number;
  allowanceApprovedPaise: number;
  totalClaimedPaise: number;
  totalApprovedPaise: number; // Strictly personal cash-reimbursable approved amount
} {
  let visitsClaimedPaise = 0;
  let expensesApprovedPaise = 0;
  let personalVisitsPaise = 0;
  let advanceVisitsPaise = 0;
  let personalApprovedVisitsPaise = 0;
  let advanceApprovedVisitsPaise = 0;

  for (const v of visits || []) {
    for (const exp of v.expenses || []) {
      const cPaise = toPaise(Number(exp.claimedAmount || 0));
      const aPaise =
        exp.approvedAmount !== undefined && exp.approvedAmount !== null
          ? toPaise(Number(exp.approvedAmount))
          : cPaise;
      visitsClaimedPaise += cPaise;
      expensesApprovedPaise += aPaise;
      const isAdvanceSettled =
        exp.paymentSource === 'advance' || Boolean(exp.settledViaAdvanceId);
      if (isAdvanceSettled) {
        advanceVisitsPaise += cPaise;
        advanceApprovedVisitsPaise += aPaise;
      } else {
        personalVisitsPaise += cPaise;
        personalApprovedVisitsPaise += aPaise;
      }
    }
  }

  const allowanceGeneratedPaise = siteAllowance
    ? toPaise(Number(siteAllowance.generatedAmount || 0))
    : 0;
  const allowanceApprovedPaise =
    siteAllowance && siteAllowance.status !== 'Rejected'
      ? toPaise(Number(siteAllowance.approvedAmount ?? siteAllowance.generatedAmount ?? 0))
      : 0;

  const personalApprovedPaise = personalApprovedVisitsPaise + allowanceApprovedPaise;
  const advanceApprovedPaise = advanceApprovedVisitsPaise;
  const grossApprovedPaise = personalApprovedPaise + advanceApprovedPaise;

  return {
    visitsClaimedPaise,
    expensesApprovedPaise,
    personalClaimedPaise: personalVisitsPaise + allowanceApprovedPaise,
    advanceClaimedPaise: advanceVisitsPaise,
    personalApprovedPaise,
    advanceApprovedPaise,
    grossApprovedPaise,
    allowanceGeneratedPaise,
    allowanceApprovedPaise,
    totalClaimedPaise: visitsClaimedPaise + allowanceGeneratedPaise,
    totalApprovedPaise: personalApprovedPaise,
  };
}

export const parseIsoDateParts = (
  dateStr: string
): { year: number; month0: number; day: number } | null => {
  const m = String(dateStr || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const year = parseInt(m[1], 10);
  const month0 = parseInt(m[2], 10) - 1;
  const day = parseInt(m[3], 10);
  if (month0 < 0 || month0 > 11 || day < 1 || day > 31) return null;
  const check = new Date(Date.UTC(year, month0, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month0 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month0, day };
};

export const parseMonthKey = (
  claimMonthKey: string
): { year: number; month: number } | null => {
  const m = String(claimMonthKey || '').trim().match(/^(\d{4})-(0[1-9]|1[0-2])$/);
  if (!m) return null;
  return { year: parseInt(m[1], 10), month: parseInt(m[2], 10) };
};

export type PaymentMode = 'Cash' | 'Bank Transfer' | 'UPI';
export const VALID_PAYMENT_MODES = new Set<PaymentMode>(['Cash', 'Bank Transfer', 'UPI']);

export function addDaysIsoServer(dateStr: string, days: number): string {
  const parts = parseIsoDateParts(dateStr);
  if (!parts) return dateStr;
  const d = new Date(Date.UTC(parts.year, parts.month0, parts.day + days));
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export const getDaysBetweenDates = (startDate: string, endDate: string): number => {
  const sp = parseIsoDateParts(startDate);
  const ep = parseIsoDateParts(endDate);
  if (!sp || !ep) return 1;
  const sUtc = Date.UTC(sp.year, sp.month0, sp.day);
  const eUtc = Date.UTC(ep.year, ep.month0, ep.day);
  const diffDays = Math.round((eUtc - sUtc) / (1000 * 60 * 60 * 24));
  return Math.max(1, diffDays);
};

export interface ServerCategoryConfig {
  key: ExpenseCategoryKey;
  label: string;
  enabled: boolean;
  requiresReceipt: boolean;
  hasCap: boolean;
  localCap: number | null;
  outstationCap: number | null;
  capByDesignation: boolean;
}

export interface ServerDesignationCapConfig {
  designation: string;
  mealLocalDailyCap: number;
  mealOutstationDailyCap: number;
  lodgeLocalDailyCap: number;
  lodgeOutstationDailyCap: number;
}

export interface ServerLateException {
  id: string;
  employeeId: string;
  employeeName: string;
  claimMonth: string;
  extendedUntilDate: string;
  reason: string;
}

export interface ServerClaimsSettings {
  companyId: string;
  ownBikeRatePerKm: number;
  mealReceiptRequiredAbove: number;
  submissionDeadlineDay: number;
  allowLateSubmissionsWithException: boolean;
  advanceSettlementMaxDays: number;
  categories: ServerCategoryConfig[];
  designationCaps: ServerDesignationCapConfig[];
  lateSubmissionExceptions: ServerLateException[];
}

const DEFAULT_SERVER_CATEGORIES: ServerCategoryConfig[] = [
  { key: 'public_transport', label: 'Public Transport (Bus / Train / Metro)', enabled: true, requiresReceipt: true, hasCap: true, localCap: 300, outstationCap: 1500, capByDesignation: false },
  { key: 'cab_taxi', label: 'Cab / Taxi / Auto', enabled: true, requiresReceipt: true, hasCap: true, localCap: 600, outstationCap: 2500, capByDesignation: false },
  { key: 'own_bike', label: 'Own Bike Travel', enabled: true, requiresReceipt: false, hasCap: false, localCap: null, outstationCap: null, capByDesignation: false },
  { key: 'lodge_hotel', label: 'Lodge / Hotel Stay', enabled: true, requiresReceipt: true, hasCap: true, localCap: 1500, outstationCap: 2500, capByDesignation: true },
  { key: 'site_allowance', label: 'Site Allowance', enabled: true, requiresReceipt: false, hasCap: false, localCap: null, outstationCap: null, capByDesignation: false },
  { key: 'meals', label: 'Meals & Refreshments', enabled: true, requiresReceipt: false, hasCap: true, localCap: 350, outstationCap: 600, capByDesignation: true },
  { key: 'parking', label: 'Parking Charges', enabled: true, requiresReceipt: true, hasCap: false, localCap: null, outstationCap: null, capByDesignation: false },
  { key: 'tolls', label: 'Highway / FASTag Tolls', enabled: true, requiresReceipt: true, hasCap: false, localCap: null, outstationCap: null, capByDesignation: false },
  { key: 'other_approved', label: 'Other Approved Site Expenses', enabled: true, requiresReceipt: true, hasCap: true, localCap: 500, outstationCap: 1500, capByDesignation: false },
];

export function buildDefaultServerClaimsSettings(companyId: string): ServerClaimsSettings {
  return {
    companyId,
    ownBikeRatePerKm: 4,
    mealReceiptRequiredAbove: 350,
    submissionDeadlineDay: 3,
    allowLateSubmissionsWithException: true,
    advanceSettlementMaxDays: 30,
    categories: DEFAULT_SERVER_CATEGORIES.map((c) => ({ ...c })),
    designationCaps: [],
    lateSubmissionExceptions: [],
  };
}

export function mergeClaimsSettingsFromDoc(
  companyId: string,
  docData?: Record<string, any> | null
): ServerClaimsSettings {
  const base = buildDefaultServerClaimsSettings(companyId);
  if (!docData) return base;

  const rawCategories = Array.isArray(docData.categories) ? docData.categories : [];
  const categories = base.categories.map((defCat) => {
    const found = rawCategories.find((c: any) => c && c.key === defCat.key);
    return found ? { ...defCat, ...found } : defCat;
  });

  return {
    companyId,
    ownBikeRatePerKm:
      typeof docData.ownBikeRatePerKm === 'number' && Number.isFinite(docData.ownBikeRatePerKm) && docData.ownBikeRatePerKm >= 0
        ? fromPaise(toPaise(docData.ownBikeRatePerKm))
        : base.ownBikeRatePerKm,
    mealReceiptRequiredAbove:
      typeof docData.mealReceiptRequiredAbove === 'number' && Number.isFinite(docData.mealReceiptRequiredAbove) && docData.mealReceiptRequiredAbove >= 0
        ? fromPaise(toPaise(docData.mealReceiptRequiredAbove))
        : base.mealReceiptRequiredAbove,
    submissionDeadlineDay: Math.min(
      28,
      Math.max(1, parseInt(String(docData.submissionDeadlineDay ?? base.submissionDeadlineDay), 10) || base.submissionDeadlineDay)
    ),
    allowLateSubmissionsWithException:
      docData.allowLateSubmissionsWithException !== false,
    advanceSettlementMaxDays: Math.min(
      30,
      Math.max(1, parseInt(String(docData.advanceSettlementMaxDays ?? base.advanceSettlementMaxDays), 10) || base.advanceSettlementMaxDays)
    ),
    categories,
    designationCaps: Array.isArray(docData.designationCaps) ? docData.designationCaps : [],
    lateSubmissionExceptions: Array.isArray(docData.lateSubmissionExceptions)
      ? docData.lateSubmissionExceptions
      : [],
  };
}

export function checkDeadlineServer(
  claimMonthKey: string,
  employeeId: string,
  settings: ServerClaimsSettings,
  nowMs: number,
  istDateStr: string
): {
  canSubmit: boolean;
  isLateSubmission: boolean;
  lateExceptionId?: string;
  message: string;
} {
  const parsed = parseMonthKey(claimMonthKey);
  if (!parsed) {
    return { canSubmit: false, isLateSubmission: false, message: 'Invalid claim month format (expected YYYY-MM).' };
  }
  const targetUtcRef = new Date(Date.UTC(parsed.year, parsed.month, 1));
  const targetYear = targetUtcRef.getUTCFullYear();
  const targetMonth = String(targetUtcRef.getUTCMonth() + 1).padStart(2, '0');
  const targetDay = String(Math.min(28, Math.max(1, settings.submissionDeadlineDay))).padStart(2, '0');
  const deadlineDate = new Date(`${targetYear}-${targetMonth}-${targetDay}T23:59:59.999+05:30`);
  const deadlineLabel = `${targetDay}-${targetMonth}-${targetYear}`;

  if (nowMs <= deadlineDate.getTime()) {
    return {
      canSubmit: true,
      isLateSubmission: false,
      message: `Submission open until ${deadlineLabel}.`,
    };
  }

  const matchingException = settings.allowLateSubmissionsWithException
    ? (settings.lateSubmissionExceptions || []).find(
      (ex) =>
        String(ex.employeeId || '').toLowerCase() === employeeId.toLowerCase() &&
        ex.claimMonth === claimMonthKey &&
        String(ex.extendedUntilDate || '') >= istDateStr
    )
    : undefined;

  if (matchingException) {
    return {
      canSubmit: true,
      isLateSubmission: true,
      lateExceptionId: matchingException.id,
      message: `Late submission authorized until ${matchingException.extendedUntilDate}.`,
    };
  }

  return {
    canSubmit: false,
    isLateSubmission: true,
    message: `Submission deadline (${deadlineLabel}) has passed for ${claimMonthKey}. Admin late-submission exception is required.`,
  };
}

function getTieredFallbackCap(
  designation: string
): {
  mealLocalDailyCap: number;
  mealOutstationDailyCap: number;
  lodgeLocalDailyCap: number;
  lodgeOutstationDailyCap: number;
} {
  const lower = (designation || '').toLowerCase();
  if (lower.includes('director') || lower.includes('chief') || lower.includes('head')) {
    return { mealLocalDailyCap: 600, mealOutstationDailyCap: 1000, lodgeLocalDailyCap: 3000, lodgeOutstationDailyCap: 4500 };
  }
  if (lower.includes('manager') || lower.includes('lead') || lower.includes('signatory')) {
    return { mealLocalDailyCap: 450, mealOutstationDailyCap: 800, lodgeLocalDailyCap: 2200, lodgeOutstationDailyCap: 3500 };
  }
  if (lower.includes('senior') || lower.includes('specialist')) {
    return { mealLocalDailyCap: 350, mealOutstationDailyCap: 650, lodgeLocalDailyCap: 1600, lodgeOutstationDailyCap: 2600 };
  }
  return { mealLocalDailyCap: 350, mealOutstationDailyCap: 500, lodgeLocalDailyCap: 1200, lodgeOutstationDailyCap: 2000 };
}

export function getCategoryCapPaiseServer(
  categoryKey: ExpenseCategoryKey,
  travelScope: TravelScope,
  designation: string,
  settings: ServerClaimsSettings,
  stayNights: number
): { hasCap: boolean; capLimitPaise: number | null } {
  if (
    categoryKey === 'parking' ||
    categoryKey === 'tolls' ||
    categoryKey === 'own_bike' ||
    categoryKey === 'site_allowance'
  ) {
    return { hasCap: false, capLimitPaise: null };
  }

  const catConfig = settings.categories.find((c) => c.key === categoryKey);
  if (!catConfig || !catConfig.hasCap) {
    return { hasCap: false, capLimitPaise: null };
  }

  if (categoryKey === 'lodge_hotel' || categoryKey === 'meals') {
    const desigMatch =
      settings.designationCaps.find(
        (d) => String(d.designation || '').toLowerCase() === (designation || '').toLowerCase()
      ) || getTieredFallbackCap(designation);

    if (categoryKey === 'meals') {
      const cap =
        travelScope === 'Local' ? desigMatch.mealLocalDailyCap : desigMatch.mealOutstationDailyCap;
      return { hasCap: true, capLimitPaise: toPaise(cap) };
    }

    const perNight =
      travelScope === 'Local' ? desigMatch.lodgeLocalDailyCap : desigMatch.lodgeOutstationDailyCap;
    return { hasCap: true, capLimitPaise: toPaise(perNight) * Math.max(1, stayNights) };
  }

  const baseCap = travelScope === 'Local' ? catConfig.localCap : catConfig.outstationCap;
  if (baseCap === null || baseCap === undefined) {
    return { hasCap: false, capLimitPaise: null };
  }
  return { hasCap: true, capLimitPaise: toPaise(baseCap) };
}

function getAllowedStorageBuckets(): string[] {
  const projectId = resolveAdminProjectId(process.env);
  const candidates = [
    (process.env.FIREBASE_STORAGE_BUCKET || '').trim(),
    (process.env.VITE_FIREBASE_STORAGE_BUCKET || '').trim(),
    `${projectId}.firebasestorage.app`,
    `${projectId}.appspot.com`,
  ].filter(Boolean);
  return Array.from(new Set(candidates));
}

function extractBucketAndPathFromStorageUrl(rawUrl: string): { bucket: string; objectPath: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  const emulatingStorage = Boolean(process.env.FIREBASE_STORAGE_EMULATOR_HOST || isEmulatorMode());
  const host = parsed.hostname.toLowerCase();
  const isLocalEmulatorHost = host === '127.0.0.1' || host === 'localhost';

  if (!emulatingStorage && parsed.protocol !== 'https:') {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }

  const isFirebaseHost =
    host === 'firebasestorage.googleapis.com' ||
    host === 'storage.googleapis.com' ||
    (emulatingStorage && isLocalEmulatorHost);
  if (!isFirebaseHost) {
    return null;
  }

  // Format 1: /v0/b/<bucket>/o/<urlEncodedObjectPath>
  const v0Match = parsed.pathname.match(/^\/v0\/b\/([^/]+)\/o\/(.+)$/);
  if (v0Match) {
    return {
      bucket: decodeURIComponent(v0Match[1]),
      objectPath: decodeURIComponent(v0Match[2]),
    };
  }

  // Format 2: /download/storage/v1/b/<bucket>/o/<urlEncodedObjectPath>
  const dlMatch = parsed.pathname.match(/^\/download\/storage\/v1\/b\/([^/]+)\/o\/(.+)$/);
  if (dlMatch) {
    return {
      bucket: decodeURIComponent(dlMatch[1]),
      objectPath: decodeURIComponent(dlMatch[2]),
    };
  }

  // Format 3: storage.googleapis.com/<bucket>/<objectPath>
  if (host === 'storage.googleapis.com') {
    const parts = parsed.pathname.replace(/^\/+/, '').split('/');
    if (parts.length >= 2) {
      return {
        bucket: decodeURIComponent(parts[0]),
        objectPath: decodeURIComponent(parts.slice(1).join('/')),
      };
    }
  }

  return null;
}

export interface SanitizedReceipt {
  id: string;
  fileName: string;
  fileType: string;
  fileSizeBytes: number;
  storagePath: string;
  downloadUrl: string;
  uploadedAt: string;
  uploadedBy: string;
}

export async function verifyAndSanitizeReceiptsServer(params: {
  rawReceipts: unknown;
  companyId: string;
  employeeId: string;
  claimId: string;
  prefixLabel: string;
}): Promise<SanitizedReceipt[]> {
  const { rawReceipts, companyId, employeeId, claimId, prefixLabel } = params;
  if (!Array.isArray(rawReceipts)) return [];

  const allowedBuckets = getAllowedStorageBuckets();
  const expectedPathPrefix = `companies/${companyId}/claims/${employeeId}/${claimId}/`;
  const storage = getStorage(getAdminApp());
  const sanitized: SanitizedReceipt[] = [];

  for (let i = 0; i < rawReceipts.length; i++) {
    const r = rawReceipts[i] as Record<string, any>;
    if (!r || typeof r !== 'object') {
      const err: any = new Error(`${prefixLabel}: Invalid receipt attachment entry.`);
      err.statusCode = 400;
      throw err;
    }

    const fileName = String(r.fileName || '').trim();
    const fileType = String(r.fileType || '').trim().toLowerCase();
    const fileSizeBytes = Number(r.fileSizeBytes);
    const storagePath = String(r.storagePath || '').trim();
    const downloadUrl = String(r.downloadUrl || '').trim();

    if (
      downloadUrl.toLowerCase().startsWith('data:') ||
      downloadUrl.toLowerCase().startsWith('blob:') ||
      downloadUrl.toLowerCase().startsWith('javascript:')
    ) {
      const err: any = new Error(
        `${prefixLabel}: Inline data or unverified client URLs are strictly prohibited for receipts.`
      );
      err.statusCode = 400;
      throw err;
    }

    const dotIdx = fileName.lastIndexOf('.');
    const ext = dotIdx >= 0 ? fileName.slice(dotIdx).toLowerCase() : '';
    if (!ALLOWED_RECEIPT_MIME_TYPES.has(fileType) || !ALLOWED_RECEIPT_EXTENSIONS.has(ext)) {
      const err: any = new Error(
        `${prefixLabel}: Unsupported receipt file "${fileName || 'unknown'}". Allowed formats: JPEG, PNG, WebP, PDF.`
      );
      err.statusCode = 400;
      throw err;
    }

    if (!Number.isFinite(fileSizeBytes) || fileSizeBytes <= 0 || fileSizeBytes > MAX_RECEIPT_BYTES) {
      const err: any = new Error(
        `${prefixLabel}: Receipt "${fileName}" exceeds 5 MB limit or is empty.`
      );
      err.statusCode = 400;
      throw err;
    }

    if (
      !storagePath ||
      storagePath.includes('..') ||
      storagePath.includes('\\') ||
      !storagePath.startsWith(expectedPathPrefix)
    ) {
      const err: any = new Error(
        `${prefixLabel}: Receipt storage path does not match your company/claim ownership scope.`
      );
      err.statusCode = 403;
      throw err;
    }

    const parsedUrl = extractBucketAndPathFromStorageUrl(downloadUrl);
    if (
      !parsedUrl ||
      parsedUrl.objectPath !== storagePath ||
      !allowedBuckets.includes(parsedUrl.bucket)
    ) {
      const err: any = new Error(
        `${prefixLabel}: Receipt download URL is not an authentic Firebase Storage reference for "${storagePath}".`
      );
      err.statusCode = 400;
      throw err;
    }

    // Verify actual object existence and metadata in Firebase Storage
    try {
      const [meta] = await storage.bucket(parsedUrl.bucket).file(storagePath).getMetadata();
      const storedSize = Number(meta.size || 0);
      const storedType = String(meta.contentType || '').trim().toLowerCase();
      if (!storedSize || storedSize > MAX_RECEIPT_BYTES) {
        const err: any = new Error(
          `${prefixLabel}: Stored receipt "${fileName}" size (${storedSize} bytes) failed security verification.`
        );
        err.statusCode = 400;
        throw err;
      }
      if (storedType && !ALLOWED_RECEIPT_MIME_TYPES.has(storedType)) {
        const err: any = new Error(
          `${prefixLabel}: Stored receipt content-type "${storedType}" is not permitted.`
        );
        err.statusCode = 400;
        throw err;
      }
    } catch (err: any) {
      if (err?.statusCode) throw err;
      const notFoundErr: any = new Error(
        `${prefixLabel}: Receipt "${fileName}" could not be verified in Firebase Storage.`
      );
      notFoundErr.statusCode = 400;
      throw notFoundErr;
    }

    sanitized.push({
      id: String(r.id || `REC-${i + 1}`).slice(0, 80),
      fileName: fileName.slice(0, 180),
      fileType,
      fileSizeBytes,
      storagePath,
      downloadUrl,
      uploadedAt: String(r.uploadedAt || new Date().toISOString()),
      uploadedBy: String(r.uploadedBy || employeeId).slice(0, 120),
    });
  }

  return sanitized;
}

export async function validateAndBuildVisitsServer(params: {
  action: ClaimAction;
  rawVisits: unknown;
  companyId: string;
  employeeId: string;
  claimId: string;
  claimMonthKey: string;
  designation: string;
  settings: ServerClaimsSettings;
  istDateStr: string;
  joiningDate?: string;
  relievingDate?: string | null;
  verifyAdvanceIds?: (advanceIds: string[]) => Promise<void>;
}): Promise<{
  visits: any[];
  totalClaimed: number;
  personalClaimed: number;
  advanceClaimed: number;
  hasExcessClaims: boolean;
  referencedAdvanceIds: string[];
}> {
  const {
    action,
    rawVisits,
    companyId,
    employeeId,
    claimId,
    claimMonthKey,
    designation,
    settings,
    istDateStr,
    joiningDate,
    relievingDate,
  } = params;
  const joinStr = (joiningDate || '').trim();
  const relieveStr = (relievingDate || '').trim();

  const isSubmission = action === 'submit' || action === 'resubmit';
  if (!Array.isArray(rawVisits)) {
    const err: any = new Error('Visits payload must be an array.');
    err.statusCode = 400;
    throw err;
  }

  if (isSubmission && rawVisits.length === 0) {
    const err: any = new Error('Add at least one customer/site visit before submitting.');
    err.statusCode = 400;
    throw err;
  }

  const seenVisitIds = new Set<string>();
  const seenExpenseIds = new Set<string>();
  const seenDuplicateSignatures = new Set<string>();
  const seenNonMealReceiptPaths = new Set<string>();
  const referencedAdvanceIds = new Set<string>();

  // Pre-verify all uploaded receipts against Firebase Storage first (and build daily meal stats)
  const dailyMealTotalPaise: Record<string, number> = {};
  const dailyMealHasReceipt: Record<string, boolean> = {};
  const dailyMealMaxCapPaise: Record<string, number> = {};
  const sanitizedVisitsPrePass: Array<{
    visit: Record<string, any>;
    travelScope: TravelScope;
    expenses: Array<{ raw: Record<string, any>; receipts: SanitizedReceipt[]; computedPaise: number; ratePerKm?: number; category: ExpenseCategoryKey; travelScope: TravelScope; stayNights: number }>;
  }> = [];

  for (let vIdx = 0; vIdx < rawVisits.length; vIdx++) {
    const rawVisit = rawVisits[vIdx] as Record<string, any>;
    if (!rawVisit || typeof rawVisit !== 'object') {
      const err: any = new Error(`Visit #${vIdx + 1}: Invalid visit object.`);
      err.statusCode = 400;
      throw err;
    }

    const visitId = String(rawVisit.id || `VIS-${vIdx + 1}`).trim().slice(0, 80);
    if (seenVisitIds.has(visitId)) {
      const err: any = new Error(`Duplicate visit ID "${visitId}" detected.`);
      err.statusCode = 400;
      throw err;
    }
    seenVisitIds.add(visitId);

    const customerName = String(rawVisit.customerName || '').trim();
    const siteLocation = String(rawVisit.siteLocation || '').trim();
    const startDate = String(rawVisit.startDate || '').trim();
    const endDate = String(rawVisit.endDate || '').trim();
    const travelScope: TravelScope = rawVisit.travelScope === 'Outstation' ? 'Outstation' : 'Local';

    if (isSubmission) {
      if (!customerName) {
        const err: any = new Error(`Visit #${vIdx + 1}: Customer name is required.`);
        err.statusCode = 400;
        throw err;
      }
      if (!siteLocation) {
        const err: any = new Error(`Visit #${vIdx + 1}: Site location is required.`);
        err.statusCode = 400;
        throw err;
      }
    }

    if (startDate || isSubmission) {
      if (!parseIsoDateParts(startDate) || !parseIsoDateParts(endDate)) {
        const err: any = new Error(`Visit #${vIdx + 1}: Valid YYYY-MM-DD start and end dates are required.`);
        err.statusCode = 400;
        throw err;
      }
      if (endDate < startDate) {
        const err: any = new Error(`Visit #${vIdx + 1}: Visit end date cannot precede start date.`);
        err.statusCode = 400;
        throw err;
      }
      if (startDate.slice(0, 7) > claimMonthKey || endDate.slice(0, 7) < claimMonthKey) {
        const err: any = new Error(
          `Visit #${vIdx + 1}: Visit dates (${startDate} to ${endDate}) must cover claim month ${claimMonthKey}.`
        );
        err.statusCode = 400;
        throw err;
      }
      if (joinStr && endDate < joinStr) {
        const err: any = new Error(
          `Visit #${vIdx + 1}: Visit dates cannot end prior to joining date (${joinStr}).`
        );
        err.statusCode = 400;
        throw err;
      }
      if (relieveStr && startDate > relieveStr) {
        const err: any = new Error(
          `Visit #${vIdx + 1}: Visit dates cannot start after relieving date (${relieveStr}).`
        );
        err.statusCode = 400;
        throw err;
      }
    }

    if (rawVisit.advanceId) {
      referencedAdvanceIds.add(String(rawVisit.advanceId).trim());
    }

    const rawExpenses = Array.isArray(rawVisit.expenses) ? rawVisit.expenses : [];
    if (isSubmission && rawExpenses.length === 0) {
      const err: any = new Error(`Visit #${vIdx + 1}: Add at least one expense entry.`);
      err.statusCode = 400;
      throw err;
    }

    const preparedExpenses: typeof sanitizedVisitsPrePass[number]['expenses'] = [];

    for (let eIdx = 0; eIdx < rawExpenses.length; eIdx++) {
      const rawExp = rawExpenses[eIdx] as Record<string, any>;
      if (!rawExp || typeof rawExp !== 'object') {
        const err: any = new Error(`Visit #${vIdx + 1} • Expense #${eIdx + 1}: Invalid expense object.`);
        err.statusCode = 400;
        throw err;
      }

      const expId = String(rawExp.id || `EXP-${vIdx + 1}-${eIdx + 1}`).trim().slice(0, 80);
      if (seenExpenseIds.has(expId)) {
        const err: any = new Error(`Duplicate expense ID "${expId}" detected.`);
        err.statusCode = 400;
        throw err;
      }
      seenExpenseIds.add(expId);

      const category = String(rawExp.category || '').trim() as ExpenseCategoryKey;
      if (!MANUAL_CATEGORY_KEYS.has(category)) {
        const err: any = new Error(
          category === 'site_allowance'
            ? `Visit #${vIdx + 1} • Expense #${eIdx + 1}: Site Allowance cannot be manually claimed as a visit expense.`
            : `Visit #${vIdx + 1} • Expense #${eIdx + 1}: Invalid expense category "${category}".`
        );
        err.statusCode = 400;
        throw err;
      }

      const catCfg = settings.categories.find((c) => c.key === category);
      if (catCfg && catCfg.enabled === false) {
        const err: any = new Error(
          `Visit #${vIdx + 1} • Expense #${eIdx + 1}: Category "${catCfg.label}" is disabled by Company Admin.`
        );
        err.statusCode = 400;
        throw err;
      }

      const prefixLabel = `Visit #${vIdx + 1} • Expense #${eIdx + 1} (${catCfg?.label || category})`;
      const expScope: TravelScope =
        rawExp.travelScope === 'Outstation'
          ? 'Outstation'
          : rawExp.travelScope === 'Local'
            ? 'Local'
            : travelScope;
      const expDate = String(rawExp.date || '').trim();
      const description = String(rawExp.description || '').trim();

      if (expDate || isSubmission) {
        if (!parseIsoDateParts(expDate)) {
          const err: any = new Error(`${prefixLabel}: Valid expense date (YYYY-MM-DD) is required.`);
          err.statusCode = 400;
          throw err;
        }
        if (expDate.slice(0, 7) !== claimMonthKey) {
          const err: any = new Error(
            `${prefixLabel}: Expense date (${expDate}) must belong to claim month ${claimMonthKey}.`
          );
          err.statusCode = 400;
          throw err;
        }
        if (startDate && endDate && (expDate < startDate || expDate > endDate)) {
          const err: any = new Error(
            `${prefixLabel}: Expense date (${expDate}) must fall within visit dates (${startDate} to ${endDate}).`
          );
          err.statusCode = 400;
          throw err;
        }
        if (expDate > istDateStr) {
          const err: any = new Error(
            `${prefixLabel}: Expense date (${expDate}) cannot be in the future (today IST is ${istDateStr}).`
          );
          err.statusCode = 400;
          throw err;
        }
        if (joinStr && expDate < joinStr) {
          const err: any = new Error(
            `${prefixLabel}: Expense date (${expDate}) cannot precede joining date (${joinStr}).`
          );
          err.statusCode = 400;
          throw err;
        }
        if (relieveStr && expDate > relieveStr) {
          const err: any = new Error(
            `${prefixLabel}: Expense date (${expDate}) cannot be after relieving date (${relieveStr}).`
          );
          err.statusCode = 400;
          throw err;
        }
      }

      let computedPaise = 0;
      let ratePerKm: number | undefined;
      if (category === 'own_bike') {
        const km = Number(rawExp.kilometres ?? 0);
        if (!Number.isFinite(km) || km < 0 || km > 10000 || (isSubmission && km <= 0)) {
          const err: any = new Error(
            `${prefixLabel}: Enter valid total kilometres (> 0 and <= 10,000 km).`
          );
          err.statusCode = 400;
          throw err;
        }
        ratePerKm = settings.ownBikeRatePerKm;
        computedPaise = computeBikeExpensePaise(ratePerKm, km);
      } else {
        const rawAmt = Number(rawExp.claimedAmount ?? 0);
        if (!Number.isFinite(rawAmt) || rawAmt < 0 || (isSubmission && rawAmt <= 0)) {
          const err: any = new Error(`${prefixLabel}: Expense amount must be a positive number.`);
          err.statusCode = 400;
          throw err;
        }
        computedPaise = toPaise(rawAmt);
        if (computedPaise > MAX_SINGLE_EXPENSE_PAISE) {
          const err: any = new Error(`${prefixLabel}: Expense amount exceeds single-entry safety maximum.`);
          err.statusCode = 400;
          throw err;
        }
        if (PETROL_KEYWORDS_REGEX.test(description)) {
          const err: any = new Error(
            `${prefixLabel}: Separate petrol/fuel claims are not allowed. Use "Own Bike Travel".`
          );
          err.statusCode = 400;
          throw err;
        }
      }

      let stayNights = 1;
      const stayCheckInDate = String(rawExp.stayCheckInDate || '').trim();
      const stayCheckOutDate = String(rawExp.stayCheckOutDate || '').trim();
      if (category === 'lodge_hotel' && (isSubmission || stayCheckInDate || stayCheckOutDate)) {
        if (!parseIsoDateParts(stayCheckInDate) || !parseIsoDateParts(stayCheckOutDate)) {
          const err: any = new Error(`${prefixLabel}: Valid hotel check-in and check-out dates are mandatory.`);
          err.statusCode = 400;
          throw err;
        }
        if (stayCheckOutDate < stayCheckInDate) {
          const err: any = new Error(`${prefixLabel}: Hotel check-out date cannot precede check-in date.`);
          err.statusCode = 400;
          throw err;
        }
        if (startDate && endDate && (stayCheckInDate < startDate || stayCheckOutDate > endDate)) {
          const err: any = new Error(
            `${prefixLabel}: Hotel stay dates must fall within visit dates (${startDate} to ${endDate}).`
          );
          err.statusCode = 400;
          throw err;
        }
        stayNights = getDaysBetweenDates(stayCheckInDate, stayCheckOutDate);
        if (stayNights > 31) {
          const err: any = new Error(`${prefixLabel}: Hotel stay exceeds 31 nights per visit entry.`);
          err.statusCode = 400;
          throw err;
        }
      }

      const paymentSource: PaymentSource = rawExp.paymentSource === 'advance' ? 'advance' : 'personal';
      const advanceId = rawExp.advanceId ? String(rawExp.advanceId).trim() : undefined;
      if (paymentSource === 'advance') {
        if (!advanceId && isSubmission) {
          const err: any = new Error(`${prefixLabel}: Advance ID is required when payment source is Company Advance.`);
          err.statusCode = 400;
          throw err;
        }
        if (advanceId) referencedAdvanceIds.add(advanceId);
      }

      // Always verify receipts even on draft so unverified / data: URLs can never be persisted
      const receipts = await verifyAndSanitizeReceiptsServer({
        rawReceipts: rawExp.receipts,
        companyId,
        employeeId,
        claimId,
        prefixLabel,
      });

      if (category !== 'meals') {
        for (const rec of receipts) {
          if (seenNonMealReceiptPaths.has(rec.storagePath)) {
            const err: any = new Error(
              `${prefixLabel}: Duplicate receipt reference "${rec.fileName}" reused across multiple expenses.`
            );
            err.statusCode = 400;
            throw err;
          }
          seenNonMealReceiptPaths.add(rec.storagePath);
        }
      }

      if (isSubmission && category !== 'own_bike' && category !== 'meals') {
        const requiresReceipt = catCfg ? catCfg.requiresReceipt : true;
        if (requiresReceipt && receipts.length === 0) {
          const err: any = new Error(`${prefixLabel}: Supporting bill/ticket receipt is mandatory.`);
          err.statusCode = 400;
          throw err;
        }
      }

      // Detect exact duplicate expense entry within submission
      if (isSubmission && computedPaise > 0) {
        const dupSig = [
          customerName.toLowerCase(),
          category,
          expDate,
          String(computedPaise),
          description.toLowerCase(),
        ].join('|');
        if (seenDuplicateSignatures.has(dupSig)) {
          const err: any = new Error(
            `${prefixLabel}: Duplicate expense detected (${category} on ${expDate} for ₹${fromPaise(computedPaise).toFixed(2)}). Differentiate notes or remove duplicate entry.`
          );
          err.statusCode = 400;
          throw err;
        }
        seenDuplicateSignatures.add(dupSig);
      }

      if (category === 'meals' && expDate) {
        dailyMealTotalPaise[expDate] = (dailyMealTotalPaise[expDate] || 0) + computedPaise;
        if (receipts.length > 0) {
          dailyMealHasReceipt[expDate] = true;
        }
        const mealCap = getCategoryCapPaiseServer('meals', expScope, designation, settings, 1);
        if (mealCap.hasCap && mealCap.capLimitPaise !== null) {
          dailyMealMaxCapPaise[expDate] = Math.max(
            dailyMealMaxCapPaise[expDate] || 0,
            mealCap.capLimitPaise
          );
        }
      }

      preparedExpenses.push({
        raw: {
          ...rawExp,
          id: expId,
          date: expDate,
          category,
          travelScope: expScope,
          description: description.slice(0, 500),
          kilometres: category === 'own_bike' ? Number(rawExp.kilometres || 0) : undefined,
          stayCheckInDate: category === 'lodge_hotel' ? stayCheckInDate : undefined,
          stayCheckOutDate: category === 'lodge_hotel' ? stayCheckOutDate : undefined,
          paymentSource,
          advanceId: paymentSource === 'advance' ? advanceId : undefined,
          excessJustification: String(rawExp.excessJustification || '').trim().slice(0, 500),
        },
        receipts,
        computedPaise,
        ratePerKm,
        category,
        travelScope: expScope,
        stayNights,
      });
    }

    sanitizedVisitsPrePass.push({
      visit: {
        id: visitId,
        customerName: customerName.slice(0, 160),
        siteLocation: siteLocation.slice(0, 160),
        travelScope,
        startDate,
        endDate,
        advanceId: rawVisit.advanceId ? String(rawVisit.advanceId).trim() : undefined,
        purpose: String(rawVisit.purpose || '').trim().slice(0, 300),
      },
      travelScope,
      expenses: preparedExpenses,
    });
  }

  // Enforce combined daily meal receipt rule (> ₹350/day combined across personal + advance)
  if (isSubmission) {
    const mealThresholdPaise = toPaise(settings.mealReceiptRequiredAbove);
    for (const [date, totalPaise] of Object.entries(dailyMealTotalPaise)) {
      if (totalPaise > mealThresholdPaise && !dailyMealHasReceipt[date]) {
        const err: any = new Error(
          `Meal receipt required for ${date}: combined daily meal total ₹${fromPaise(totalPaise).toFixed(2)} exceeds ₹${settings.mealReceiptRequiredAbove.toFixed(2)}/day across personal & advance funds.`
        );
        err.statusCode = 400;
        throw err;
      }
    }
  }

  // Second pass: compute integer paise totals & non-duplicating daily meal incremental excess
  let totalClaimedPaise = 0;
  let personalClaimedPaise = 0;
  let advanceClaimedPaise = 0;
  let hasExcessClaims = false;
  const dailyMealCumulativePaise: Record<string, number> = {};

  const finalVisits = sanitizedVisitsPrePass.map((vItem, vIdx) => {
    const finalExpenses = vItem.expenses.map((item, eIdx) => {
      const { raw, receipts, computedPaise, ratePerKm, category, travelScope, stayNights } = item;
      const prefixLabel = `Visit #${vIdx + 1} • Expense #${eIdx + 1}`;
      let isAboveCap = false;
      let excessPaise = 0;
      let capLimitApplied: number | undefined;

      if (category === 'meals' && raw.date && dailyMealMaxCapPaise[raw.date] !== undefined) {
        const dayCapPaise = dailyMealMaxCapPaise[raw.date];
        capLimitApplied = fromPaise(dayCapPaise);
        const prevPaise = dailyMealCumulativePaise[raw.date] || 0;
        const nextPaise = prevPaise + computedPaise;
        dailyMealCumulativePaise[raw.date] = nextPaise;

        const prevExcessPaise = Math.max(0, prevPaise - dayCapPaise);
        const nextExcessPaise = Math.max(0, nextPaise - dayCapPaise);
        excessPaise = nextExcessPaise - prevExcessPaise;
        isAboveCap = excessPaise > 0;
      } else {
        const capInfo = getCategoryCapPaiseServer(
          category,
          travelScope,
          designation,
          settings,
          stayNights
        );
        if (capInfo.hasCap && capInfo.capLimitPaise !== null) {
          capLimitApplied = fromPaise(capInfo.capLimitPaise);
          if (computedPaise > capInfo.capLimitPaise) {
            isAboveCap = true;
            excessPaise = computedPaise - capInfo.capLimitPaise;
          }
        }
      }

      if (isAboveCap) {
        hasExcessClaims = true;
        if (isSubmission && !raw.excessJustification) {
          const err: any = new Error(
            `${prefixLabel}: Exceeds cap of ₹${(capLimitApplied ?? 0).toFixed(2)} by ₹${fromPaise(excessPaise).toFixed(2)}. Mandatory excess justification is required.`
          );
          err.statusCode = 400;
          throw err;
        }
      }

      totalClaimedPaise += computedPaise;
      if (raw.paymentSource === 'advance') {
        advanceClaimedPaise += computedPaise;
      } else {
        personalClaimedPaise += computedPaise;
      }

      const cleanedExpense: Record<string, any> = {
        id: raw.id,
        date: raw.date,
        category,
        travelScope,
        description: raw.description,
        claimedAmount: fromPaise(computedPaise),
        paymentSource: raw.paymentSource,
        receipts,
        isAboveCap,
        excessAmount: fromPaise(excessPaise),
        status: 'Active',
      };
      if (ratePerKm !== undefined) cleanedExpense.ratePerKm = ratePerKm;
      if (raw.kilometres !== undefined) cleanedExpense.kilometres = raw.kilometres;
      if (raw.stayCheckInDate) cleanedExpense.stayCheckInDate = raw.stayCheckInDate;
      if (raw.stayCheckOutDate) cleanedExpense.stayCheckOutDate = raw.stayCheckOutDate;
      if (raw.advanceId) cleanedExpense.advanceId = raw.advanceId;
      if (capLimitApplied !== undefined) cleanedExpense.capLimitApplied = capLimitApplied;
      if (raw.excessJustification) cleanedExpense.excessJustification = raw.excessJustification;

      return cleanedExpense;
    });

    const cleanedVisit: Record<string, any> = {
      ...vItem.visit,
      expenses: finalExpenses,
    };
    if (!cleanedVisit.advanceId) delete cleanedVisit.advanceId;
    if (!cleanedVisit.purpose) delete cleanedVisit.purpose;
    return cleanedVisit;
  });

  return {
    visits: finalVisits,
    totalClaimed: fromPaise(totalClaimedPaise),
    personalClaimed: fromPaise(personalClaimedPaise),
    advanceClaimed: fromPaise(advanceClaimedPaise),
    hasExcessClaims,
    referencedAdvanceIds: Array.from(referencedAdvanceIds),
  };
}

export function computeAdvanceBalancesPaise(params: {
  issuedPaise: number;
  adjustedPaise: number;
  cashReturnedPaise: number;
  excessReimbursedPaise: number;
}): {
  outstandingPaise: number;
  shortfallDuePaise: number;
  overReimbursedPaise: number;
  settlementStatus: 'Active' | 'Partially Settled' | 'Settled';
} {
  const { issuedPaise, adjustedPaise, cashReturnedPaise, excessReimbursedPaise } = params;
  const settledAgainstAdvancePaise = adjustedPaise + cashReturnedPaise;
  const outstandingPaise = Math.max(0, issuedPaise - settledAgainstAdvancePaise);
  const totalOverAdvancePaise = Math.max(0, settledAgainstAdvancePaise - issuedPaise);
  const shortfallDuePaise = Math.max(0, totalOverAdvancePaise - excessReimbursedPaise);
  const overReimbursedPaise = Math.max(0, excessReimbursedPaise - totalOverAdvancePaise);

  let settlementStatus: 'Active' | 'Partially Settled' | 'Settled' = 'Active';
  if (outstandingPaise === 0 && shortfallDuePaise === 0 && overReimbursedPaise === 0) {
    settlementStatus = 'Settled';
  } else if (adjustedPaise > 0 || cashReturnedPaise > 0 || excessReimbursedPaise > 0) {
    settlementStatus = 'Partially Settled';
  }

  return { outstandingPaise, shortfallDuePaise, overReimbursedPaise, settlementStatus };
}

export function collectClaimReferencedAdvanceIds(claimData?: Record<string, any> | null): string[] {
  const ids = new Set<string>();
  if (!claimData || !Array.isArray(claimData.visits)) return [];
  for (const v of claimData.visits) {
    if (v?.advanceId) ids.add(String(v.advanceId).trim());
    for (const exp of v?.expenses || []) {
      if (exp?.advanceId) ids.add(String(exp.advanceId).trim());
      if (exp?.settledViaAdvanceId) ids.add(String(exp.settledViaAdvanceId).trim());
    }
  }
  return Array.from(ids).filter(Boolean);
}

export async function assertAdvanceOwnershipTx(params: {
  tx: Transaction;
  db: Firestore;
  companyId: string;
  employeeId: string;
  advanceIds: string[];
  alreadyLinkedAdvanceIds?: Set<string>;
}): Promise<void> {
  const { tx, db, companyId, employeeId, advanceIds, alreadyLinkedAdvanceIds } = params;
  const uniqueIds = Array.from(new Set(advanceIds.map((x) => String(x || '').trim()).filter(Boolean)));
  const normEmpId = employeeId.trim().toUpperCase();

  const advSnaps = await Promise.all(
    uniqueIds.map((advId) => tx.get(db.doc(`companies/${companyId}/advances/${advId}`)))
  );

  for (let i = 0; i < uniqueIds.length; i++) {
    const advId = uniqueIds[i];
    const advSnap = advSnaps[i];
    if (!advSnap.exists) {
      const err: any = new Error(`Referenced Company Advance "${advId}" does not exist.`);
      err.statusCode = 400;
      throw err;
    }
    const adv = advSnap.data() || {};
    if (
      adv.companyId !== companyId ||
      String(adv.employeeId || '').trim().toUpperCase() !== normEmpId
    ) {
      const err: any = new Error(
        `Forbidden: Company Advance "${advId}" is not assigned to employee ${employeeId}.`
      );
      err.statusCode = 403;
      throw err;
    }
    if (adv.settlementStatus === 'Closed') {
      const err: any = new Error(
        `Company Advance "${advId}" ledger is Closed and cannot accept claim expenses.`
      );
      err.statusCode = 400;
      throw err;
    }
    if (adv.settlementStatus === 'Settled' && !alreadyLinkedAdvanceIds?.has(advId)) {
      const err: any = new Error(
        `Company Advance "${advId}" is already Settled and cannot accept new expenses.`
      );
      err.statusCode = 400;
      throw err;
    }
  }
}

export async function reconcileClaimAdvancesInTx(params: {
  tx: Transaction;
  db: Firestore;
  companyId: string;
  claimId: string;
  employeeId: string;
  nextClaim: Record<string, any>;
  employeeAdvanceSnaps: QuerySnapshot<Record<string, any>>;
  extraAdvanceSnaps?: Array<DocumentSnapshot<Record<string, any>>>;
  autoSettleUnadjustedAdvances?: boolean;
  actorId: string;
  actorName: string;
  actorRole: 'employee' | 'manager' | 'admin';
  ipAddress: string;
  nowIso: string;
}): Promise<{
  visits: any[];
  updatedAdvances: Record<string, any>[];
  reconciliationNotes: string[];
}> {
  const {
    tx,
    db,
    companyId,
    claimId,
    nextClaim,
    employeeAdvanceSnaps,
    extraAdvanceSnaps = [],
    autoSettleUnadjustedAdvances = false,
    actorId,
    actorName,
    actorRole,
    ipAddress,
    nowIso,
  } = params;

  const advancesMap = new Map<string, { ref: DocumentReference; data: Record<string, any> }>();
  for (const snap of employeeAdvanceSnaps.docs) {
    if (snap.exists) {
      advancesMap.set(snap.id, { ref: snap.ref, data: snap.data() });
    }
  }
  for (const snap of extraAdvanceSnaps) {
    if (snap.exists && !advancesMap.has(snap.id)) {
      advancesMap.set(snap.id, { ref: snap.ref, data: snap.data()! });
    }
  }

  // Index all existing claim-originated adjustment entries across this employee's advances
  const existingExpToAdv = new Map<string, string>();
  const touchedAdvIds = new Set<string>();
  for (const [advId, entry] of advancesMap.entries()) {
    const adjs = Array.isArray(entry.data.adjustments) ? entry.data.adjustments : [];
    for (const adj of adjs) {
      if (adj?.claimId === claimId) {
        touchedAdvIds.add(advId);
        const expId = String(adj.expenseId || '').trim();
        if (expId) existingExpToAdv.set(expId, advId);
      }
    }
  }

  const nextStatus = String(nextClaim.status || 'Draft');
  const clearAllClaimAdjustments =
    nextStatus === 'Draft' || nextStatus === 'Returned' || nextStatus === 'Rejected';
  const istDateFallback = nowIso.slice(0, 10);

  // Build desired per-advance adjustments & normalize visits
  const desiredByAdv = new Map<string, Map<string, Record<string, any>>>();
  const normalizedVisits = (Array.isArray(nextClaim.visits) ? nextClaim.visits : []).map((visit: any) => {
    const updatedExpenses = (Array.isArray(visit.expenses) ? visit.expenses : []).map((exp: any) => {
      const settledVia = exp.settledViaAdvanceId ? String(exp.settledViaAdvanceId).trim() : undefined;
      const declaredAdv =
        exp.paymentSource === 'advance' && exp.advanceId ? String(exp.advanceId).trim() : undefined;

      // Clean up settledViaAdvanceId when returned/rejected or when expense is rejected
      if (clearAllClaimAdjustments || exp.status === 'Rejected') {
        if (settledVia) {
          const cleaned = { ...exp };
          delete cleaned.settledViaAdvanceId;
          return cleaned;
        }
        return exp;
      }

      const targetAdvId = settledVia || declaredAdv;
      if (!targetAdvId) return exp;

      const currentLinkedAdvId = existingExpToAdv.get(exp.id);
      const isAlreadyAdjustedOnSameAdv = currentLinkedAdvId === targetAdvId;
      const shouldSettle =
        isAlreadyAdjustedOnSameAdv || Boolean(autoSettleUnadjustedAdvances);

      if (!shouldSettle) return exp;

      const amtPaise = toPaise(
        Number(
          exp.approvedAmount !== undefined && exp.approvedAmount !== null
            ? exp.approvedAmount
            : exp.claimedAmount || 0
        )
      );
      if (amtPaise <= 0) {
        if (settledVia) {
          const cleaned = { ...exp };
          delete cleaned.settledViaAdvanceId;
          return cleaned;
        }
        return exp;
      }

      touchedAdvIds.add(targetAdvId);
      if (!desiredByAdv.has(targetAdvId)) {
        desiredByAdv.set(targetAdvId, new Map());
      }
      desiredByAdv.get(targetAdvId)!.set(exp.id, {
        id: `${claimId}_${exp.id}`,
        date: String(exp.date || istDateFallback),
        claimId,
        expenseId: exp.id,
        visitId: visit.id,
        customerName: visit.customerName,
        siteLocation: visit.siteLocation,
        category: exp.category,
        amount: fromPaise(amtPaise),
        description: exp.description || `${visit.customerName || 'Site'} (${exp.category})`,
      });
      return settledVia === targetAdvId ? exp : { ...exp, settledViaAdvanceId: targetAdvId };
    });
    return { ...visit, expenses: updatedExpenses };
  });

  const updatedAdvances: Record<string, any>[] = [];
  const reconciliationNotes: string[] = [];

  for (const advId of touchedAdvIds) {
    const advHolder = advancesMap.get(advId);
    if (!advHolder) {
      if (desiredByAdv.has(advId)) {
        const err: any = new Error(`Referenced Company Advance "${advId}" no longer exists.`);
        err.statusCode = 400;
        throw err;
      }
      continue;
    }

    const adv = advHolder.data;
    const prevAdjustments: any[] = Array.isArray(adv.adjustments) ? adv.adjustments : [];
    const prevForClaim = prevAdjustments.filter((a) => a?.claimId === claimId);
    const otherAdjustments = prevAdjustments.filter((a) => a?.claimId !== claimId);
    const nextForClaimMap = desiredByAdv.get(advId);
    const nextForClaim = nextForClaimMap ? Array.from(nextForClaimMap.values()) : [];

    const serializeKeyList = (list: any[]) =>
      JSON.stringify(
        list
          .map((x) => `${x.id}:${toPaise(Number(x.amount || 0))}:${x.category}:${x.date}`)
          .sort()
      );
    const prevAdjustedTotalPaise = prevAdjustments.reduce(
      (sum, a) => sum + toPaise(Number(a?.amount || 0)),
      0
    );
    const nextAdjustments = [...otherAdjustments, ...nextForClaim];
    const nextAdjustedTotalPaise = nextAdjustments.reduce(
      (sum, a) => sum + toPaise(Number(a?.amount || 0)),
      0
    );

    const claimSliceChanged = serializeKeyList(prevForClaim) !== serializeKeyList(nextForClaim);
    const storedAdjustedPaise = toPaise(Number(adv.expensesAdjustedAmount || 0));

    if (!claimSliceChanged && storedAdjustedPaise === nextAdjustedTotalPaise) {
      continue;
    }

    if (adv.settlementStatus === 'Closed') {
      const err: any = new Error(
        `Advance "${advId}" ledger is Closed and cannot be modified while reconciling claim "${claimId}".`
      );
      err.statusCode = 409;
      throw err;
    }

    const issuedPaise = toPaise(Number(adv.issuedAmount || 0));
    const cashReturnedPaise = toPaise(Number(adv.cashReturnedAmount || 0));
    const excessReimbursedPaise = toPaise(Number(adv.excessReimbursedAmount || 0));

    const beforeBal = computeAdvanceBalancesPaise({
      issuedPaise,
      adjustedPaise: prevAdjustedTotalPaise,
      cashReturnedPaise,
      excessReimbursedPaise,
    });
    const afterBal = computeAdvanceBalancesPaise({
      issuedPaise,
      adjustedPaise: nextAdjustedTotalPaise,
      cashReturnedPaise,
      excessReimbursedPaise,
    });

    if (afterBal.overReimbursedPaise > 0) {
      const err: any = new Error(
        `Cannot reverse or reduce claim adjustment on advance "${advId}": ₹${fromPaise(
          excessReimbursedPaise
        ).toFixed(2)} shortfall reimbursement was already paid to employee. Recover shortfall before reducing/returning this claim.`
      );
      err.statusCode = 409;
      throw err;
    }

    const nextClaimSlicePaise = nextForClaim.reduce(
      (s, a) => s + toPaise(Number(a.amount || 0)),
      0
    );
    const prevClaimSlicePaise = prevForClaim.reduce(
      (s, a) => s + toPaise(Number(a.amount || 0)),
      0
    );

    const updatedAdvance = stripUndefinedDeep({
      ...adv,
      expensesAdjustedAmount: fromPaise(nextAdjustedTotalPaise),
      shortfallDueAmount: fromPaise(afterBal.shortfallDuePaise),
      outstandingBalance: fromPaise(afterBal.outstandingPaise),
      settlementStatus: afterBal.settlementStatus,
      adjustments: nextAdjustments,
      updatedAt: nowIso,
    });

    tx.set(advHolder.ref, updatedAdvance);
    updatedAdvances.push(updatedAdvance);

    const noteText =
      nextClaimSlicePaise === 0
        ? `Advance ${advId} restored +₹${fromPaise(prevClaimSlicePaise).toFixed(
          2
        )} (claim ${nextStatus}; balance now ₹${fromPaise(afterBal.outstandingPaise).toFixed(2)})`
        : `Advance ${advId} reconciled: ₹${fromPaise(prevClaimSlicePaise).toFixed(
          2
        )} -> ₹${fromPaise(nextClaimSlicePaise).toFixed(2)} (balance: ₹${fromPaise(
          afterBal.outstandingPaise
        ).toFixed(2)})`;
    reconciliationNotes.push(noteText);

    const claimAuditRef = db
      .collection(`companies/${companyId}/claims/${claimId}/audit_logs`)
      .doc();
    tx.create(
      claimAuditRef,
      stripUndefinedDeep({
        id: claimAuditRef.id,
        companyId,
        claimId,
        advanceId: advId,
        actorId,
        actorName,
        actorRole,
        action:
          nextClaimSlicePaise === 0
            ? 'Advance Adjustment Reversed'
            : 'Advance Ledger Reconciled',
        previousValue: `Claim Slice ₹${fromPaise(prevClaimSlicePaise).toFixed(
          2
        )} | Adv Bal ₹${fromPaise(beforeBal.outstandingPaise).toFixed(2)}`,
        updatedValue: `Claim Slice ₹${fromPaise(nextClaimSlicePaise).toFixed(
          2
        )} | Adv Bal ₹${fromPaise(afterBal.outstandingPaise).toFixed(2)}`,
        comments: noteText,
        timestamp: nowIso,
      })
    );

    appendAuditLogInTx(tx, db, {
      companyId,
      actorEmployeeId: actorId,
      actorRole,
      action:
        nextClaimSlicePaise === 0
          ? 'ADVANCE_ADJUSTMENT_REVERSED'
          : 'ADVANCE_ADJUSTMENT_RECONCILED',
      targetType: 'advance',
      targetId: advId,
      ipAddress,
      before: {
        expensesAdjustedAmount: fromPaise(prevAdjustedTotalPaise),
        outstandingBalance: fromPaise(beforeBal.outstandingPaise),
        shortfallDueAmount: fromPaise(beforeBal.shortfallDuePaise),
        settlementStatus: adv.settlementStatus,
      },
      after: {
        expensesAdjustedAmount: fromPaise(nextAdjustedTotalPaise),
        outstandingBalance: fromPaise(afterBal.outstandingPaise),
        shortfallDueAmount: fromPaise(afterBal.shortfallDuePaise),
        settlementStatus: afterBal.settlementStatus,
      },
      details: {
        claimId,
        nextClaimStatus: nextStatus,
        previousClaimSlice: fromPaise(prevClaimSlicePaise),
        nextClaimSlice: fromPaise(nextClaimSlicePaise),
      },
    });
  }

  return {
    visits: normalizedVisits,
    updatedAdvances,
    reconciliationNotes,
  };
}
