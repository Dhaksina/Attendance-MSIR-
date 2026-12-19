import {
  collection,
  doc,
  documentId,
  Firestore,
  getDoc,
  getDocs,
  getDocsFromServer,
  limit,
  onSnapshot,
  orderBy,
  Query,
  query,
  QueryConstraint,
  QueryDocumentSnapshot,
  QuerySnapshot,
  startAfter,
  where,
} from 'firebase/firestore';
import { getFirestoreDb } from '../lib/firebase';
import { mergeQueryBucketsById } from '../utils/queryHelpers';
import { UserRole } from '../types';
import {
  ClaimAuditLog,
  ClaimPayment,
  ClaimRevision,
  CompanyClaimsSettings,
  CompanyEntitlement,
  MonthlyClaim,
  SiteAdvance,
  SiteAllowanceRun,
} from '../types/claims';
import {
  buildDefaultClaimsSettings,
  buildDefaultEntitlement,
  DEFAULT_COMPANY_ID,
} from '../utils/claimsDefaults';
import { fromPaise } from '../utils/claimsCurrency';
import { readClaimAmountPaise, readOptionalClaimAmountPaise } from '../utils/claimsMoneyHelpers';

export interface ClaimsAccessScope {
  companyId: string;
  role: UserRole;
  employeeId: string;
  teamEmployeeIds?: string[];
}

export function purgeLegacyClaimsLocalCache(companyId?: string): void {
  if (typeof localStorage === 'undefined') return;
  try {
    const prefixes = [
      'msir_claims_entitlement',
      'msir_claims_settings',
      'msir_claims_list',
      'msir_claims_advances',
      'msir_claims_payments',
      'msir_site_allowance_runs',
    ];
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (!k) continue;
      if (prefixes.some((p) => (companyId ? k === `${p}_${companyId}` : k.startsWith(`${p}_`)))) {
        localStorage.removeItem(k);
      }
    }
  } catch {
    // Ignore restricted storage contexts
  }
}

function getTargetManagerEmployeeIds(scope: ClaimsAccessScope): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const addId = (id?: string) => {
    const trimmed = (id || '').trim();
    if (!trimmed) return;
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  };
  addId(scope.employeeId);
  (scope.teamEmployeeIds || []).forEach(addId);
  return out;
}

export const CLAIMS_IN_CHUNK_SIZE = 3;
export const CLAIMS_OPERATIONAL_PAGE_SIZE = 100;
export const CLAIMS_HISTORICAL_PAGE_SIZE = 500;
export const CLAIMS_REVISIONS_PAGE_SIZE = 50;

export interface ClaimsPaginationStats {
  pagesFetched: number;
  totalDocsFetched: number;
}

export interface ClaimsQueryOptions {
  dbOverride?: Firestore;
  throwOnError?: boolean;
  pageSize?: number;
  maxPages?: number;
  signal?: AbortSignal;
  onStats?: (stats: ClaimsPaginationStats) => void;
  startDate?: string;
  endDate?: string;
  startMonthKey?: string;
  endMonthKey?: string;
  recentMonthKey?: string;
  rollingStartDate?: string;
  onError?: (err: Error) => void;
}

export function getRecentClaimsMonthKey(monthsBack: number = 3, referenceDate: Date = new Date()): string {
  const d = new Date(Date.UTC(referenceDate.getUTCFullYear(), referenceDate.getUTCMonth() - monthsBack, 1));
  return d.toISOString().slice(0, 7);
}

export function chunkIds(ids: string[], size: number = CLAIMS_IN_CHUNK_SIZE): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += size) {
    chunks.push(ids.slice(i, i + size));
  }
  return chunks;
}

async function fetchPaginatedClaimsQuery<T extends { id?: string; companyId?: string }>(
  colRef: ReturnType<typeof collection>,
  constraints: QueryConstraint[],
  options?: {
    fromServer?: boolean;
    pageSize?: number;
    maxPages?: number;
    signal?: AbortSignal;
  }
): Promise<{ items: T[]; pagesFetched: number; totalDocsFetched: number }> {
  const runGet = options?.fromServer ? getDocsFromServer : getDocs;
  const pageSize =
    typeof options?.pageSize === 'number' && options.pageSize > 0
      ? Math.floor(options.pageSize)
      : CLAIMS_HISTORICAL_PAGE_SIZE;
  const maxPages =
    typeof options?.maxPages === 'number' && options.maxPages > 0
      ? Math.floor(options.maxPages)
      : Number.POSITIVE_INFINITY;

  const items: T[] = [];
  let lastDoc: QueryDocumentSnapshot | null = null;
  let pagesFetched = 0;
  let totalDocsFetched = 0;

  while (pagesFetched < maxPages) {
    if (options?.signal?.aborted) {
      throw new DOMException('Claims query cancelled', 'AbortError');
    }
    const q: Query = lastDoc
      ? query(colRef, ...constraints, startAfter(lastDoc), limit(pageSize))
      : query(colRef, ...constraints, limit(pageSize));
    const snap: QuerySnapshot = await runGet(q);
    pagesFetched += 1;
    totalDocsFetched += snap.docs.length;
    if (options?.signal?.aborted) {
      throw new DOMException('Claims query cancelled', 'AbortError');
    }
    for (const d of snap.docs) {
      items.push({ id: d.id, ...(d.data() as T) });
    }
    if (snap.empty || snap.docs.length < pageSize) {
      break;
    }
    lastDoc = snap.docs[snap.docs.length - 1];
  }

  return { items, pagesFetched, totalDocsFetched };
}

function buildRoleScopedQuerySpecs(
  colRef: ReturnType<typeof collection>,
  scope: ClaimsAccessScope,
  extraConstraints: QueryConstraint[],
  includeManagerIdField: boolean,
  keyPrefix: string
): Array<{ key: string; constraints: QueryConstraint[] }> {
  if (scope.role === 'admin') {
    return [{ key: `${keyPrefix}_admin`, constraints: extraConstraints }];
  }
  if (scope.role === 'manager') {
    const targetIds = getTargetManagerEmployeeIds(scope);
    const idChunks = chunkIds(targetIds, CLAIMS_IN_CHUNK_SIZE);
    const specs: Array<{ key: string; constraints: QueryConstraint[] }> = idChunks.map((chunk, idx) => ({
      key: `${keyPrefix}_chunk_${idx}`,
      constraints: [where('employeeId', 'in', chunk), ...extraConstraints],
    }));
    if (includeManagerIdField) {
      specs.push({
        key: `${keyPrefix}_mgr`,
        constraints: [where('managerEmployeeId', '==', scope.employeeId), ...extraConstraints],
      });
    }
    return specs;
  }
  return [
    {
      key: `${keyPrefix}_self`,
      constraints: [where('employeeId', '==', scope.employeeId), ...extraConstraints],
    },
  ];
}

async function fetchScopedCollection<T extends { id?: string; companyId?: string }>(
  collectionName: string,
  scope: ClaimsAccessScope,
  includeManagerIdField: boolean = false,
  constraintSets: Array<{ key: string; constraints: QueryConstraint[] }> = [{ key: 'all', constraints: [orderBy(documentId(), 'asc')] }],
  options?: ClaimsQueryOptions
): Promise<T[]> {
  const firestore = options?.dbOverride || getFirestoreDb();
  if (!firestore || !scope.companyId || !scope.employeeId) return [];
  const colRef = collection(firestore, 'companies', scope.companyId, collectionName);

  const allSpecs = constraintSets.flatMap((set) =>
    buildRoleScopedQuerySpecs(colRef, scope, set.constraints, includeManagerIdField, set.key)
  );

  let totalPages = 0;
  let totalDocs = 0;
  const results = await Promise.all(
    allSpecs.map(async (spec) => {
      const res = await fetchPaginatedClaimsQuery<T>(colRef, spec.constraints, {
        fromServer: Boolean(options?.throwOnError),
        pageSize: options?.pageSize,
        maxPages: options?.maxPages,
        signal: options?.signal,
      });
      totalPages += res.pagesFetched;
      totalDocs += res.totalDocsFetched;
      return { key: spec.key, items: res.items };
    })
  );

  options?.onStats?.({ pagesFetched: totalPages, totalDocsFetched: totalDocs });
  const buckets: Record<string, T[]> = {};
  results.forEach((r) => {
    buckets[r.key] = r.items;
  });
  return mergeQueryBucketsById<T>(buckets, { companyId: scope.companyId });
}

function subscribeScopedCollection<T extends { id?: string; companyId?: string }>(
  collectionName: string,
  scope: ClaimsAccessScope,
  callback: (items: T[]) => void,
  includeManagerIdField: boolean = false,
  constraintSets: Array<{ key: string; constraints: QueryConstraint[] }> = [{ key: 'all', constraints: [] }],
  options?: ClaimsQueryOptions
): () => void {
  const firestore = options?.dbOverride || getFirestoreDb();
  if (!firestore || !scope.companyId || !scope.employeeId) return () => {};
  const colRef = collection(firestore, 'companies', scope.companyId, collectionName);

  const allSpecs = constraintSets.flatMap((set) =>
    buildRoleScopedQuerySpecs(colRef, scope, set.constraints, includeManagerIdField, set.key)
  );
  const buckets: Record<string, T[]> = {};
  let unsubscribed = false;

  const unsubs = allSpecs.map((spec) => {
    const q = spec.constraints.length ? query(colRef, ...spec.constraints) : colRef;
    return onSnapshot(
      q,
      (snap) => {
        if (unsubscribed) return;
        buckets[spec.key] = snap.docs.map((d) => ({ id: d.id, ...(d.data() as T) }));
        callback(mergeQueryBucketsById<T>(buckets, { companyId: scope.companyId }));
      },
      (err) => {
        console.warn(`Scoped ${collectionName} (${spec.key}) listener error:`, err);
        if (!unsubscribed && options?.onError) {
          options.onError(err instanceof Error ? err : new Error(String(err)));
        }
      }
    );
  });

  return () => {
    unsubscribed = true;
    unsubs.forEach((u) => u());
  };
}

function parseEntitlementDoc(companyId: string, data: Record<string, any> | undefined): CompanyEntitlement {
  const fallback = buildDefaultEntitlement(companyId);
  if (!data) return fallback;
  const isEnabled = data.claimsEnabled === true && data.packageType === 'HRMS + Claims';
  return {
    companyId: typeof data.companyId === 'string' ? data.companyId : companyId,
    companyName: typeof data.companyName === 'string' ? data.companyName : fallback.companyName,
    packageType: isEnabled ? 'HRMS + Claims' : 'HRMS Standard',
    claimsEnabled: isEnabled,
    updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : fallback.updatedAt,
    updatedBy: typeof data.updatedBy === 'string' ? data.updatedBy : 'Platform Provisioner',
  };
}

export const claimsDbService = {
  // -------------------------------------------------------------
  // COMPANY ENTITLEMENT (Read-Only on Client; Fail-Closed)
  // -------------------------------------------------------------
  async getCompanyEntitlement(
    companyId: string = DEFAULT_COMPANY_ID
  ): Promise<CompanyEntitlement> {
    purgeLegacyClaimsLocalCache(companyId);
    const firestore = getFirestoreDb();
    if (!firestore || !companyId) {
      return buildDefaultEntitlement(companyId);
    }

    const snap = await getDoc(doc(firestore, 'companies', companyId));
    if (!snap.exists()) {
      return buildDefaultEntitlement(companyId);
    }
    return parseEntitlementDoc(companyId, snap.data());
  },

  subscribeToCompanyEntitlement(
    companyId: string,
    callback: (entitlement: CompanyEntitlement) => void
  ): () => void {
    const firestore = getFirestoreDb();
    if (!firestore || !companyId) return () => {};
    return onSnapshot(
      doc(firestore, 'companies', companyId),
      (snap) => {
        if (snap.exists()) {
          callback(parseEntitlementDoc(companyId, snap.data()));
        } else {
          callback(buildDefaultEntitlement(companyId));
        }
      },
      (err) => {
        console.warn('Firestore entitlement listener notice:', err);
        callback(buildDefaultEntitlement(companyId));
      }
    );
  },

  // -------------------------------------------------------------
  // COMPANY CLAIMS SETTINGS (companies/{companyId}/claims_settings/config)
  // -------------------------------------------------------------
  _normalizeClaimsSettings(
    companyId: string,
    raw?: Partial<CompanyClaimsSettings> | null
  ): CompanyClaimsSettings {
    const defaults = buildDefaultClaimsSettings(companyId);
    if (!raw) return defaults;

    const ownBikeRatePerKmPaise =
      readOptionalClaimAmountPaise(raw, 'ownBikeRatePerKmPaise', 'ownBikeRatePerKm') ??
      Math.round(defaults.ownBikeRatePerKm * 100);
    const mealReceiptRequiredAbovePaise =
      readOptionalClaimAmountPaise(raw, 'mealReceiptRequiredAbovePaise', 'mealReceiptRequiredAbove') ??
      Math.round(defaults.mealReceiptRequiredAbove * 100);

    const categories = (Array.isArray(raw.categories) ? raw.categories : defaults.categories).map(
      (cat) => {
        const localCapPaise = readOptionalClaimAmountPaise(cat, 'localCapPaise', 'localCap');
        const outstationCapPaise = readOptionalClaimAmountPaise(cat, 'outstationCapPaise', 'outstationCap');
        return {
          ...cat,
          localCap: localCapPaise !== undefined ? fromPaise(localCapPaise) : cat.localCap ?? null,
          ...(localCapPaise !== undefined ? { localCapPaise } : {}),
          outstationCap:
            outstationCapPaise !== undefined ? fromPaise(outstationCapPaise) : cat.outstationCap ?? null,
          ...(outstationCapPaise !== undefined ? { outstationCapPaise } : {}),
        };
      }
    );

    const designationCaps = (
      Array.isArray(raw.designationCaps) ? raw.designationCaps : defaults.designationCaps
    ).map((cap) => {
      const mealLocalDailyCapPaise = readClaimAmountPaise(cap, 'mealLocalDailyCapPaise', 'mealLocalDailyCap');
      const mealOutstationDailyCapPaise = readClaimAmountPaise(
        cap,
        'mealOutstationDailyCapPaise',
        'mealOutstationDailyCap'
      );
      const lodgeLocalDailyCapPaise = readClaimAmountPaise(cap, 'lodgeLocalDailyCapPaise', 'lodgeLocalDailyCap');
      const lodgeOutstationDailyCapPaise = readClaimAmountPaise(
        cap,
        'lodgeOutstationDailyCapPaise',
        'lodgeOutstationDailyCap'
      );
      return {
        ...cap,
        mealLocalDailyCap: fromPaise(mealLocalDailyCapPaise),
        ...(cap.mealLocalDailyCapPaise !== undefined ? { mealLocalDailyCapPaise } : {}),
        mealOutstationDailyCap: fromPaise(mealOutstationDailyCapPaise),
        ...(cap.mealOutstationDailyCapPaise !== undefined ? { mealOutstationDailyCapPaise } : {}),
        lodgeLocalDailyCap: fromPaise(lodgeLocalDailyCapPaise),
        ...(cap.lodgeLocalDailyCapPaise !== undefined ? { lodgeLocalDailyCapPaise } : {}),
        lodgeOutstationDailyCap: fromPaise(lodgeOutstationDailyCapPaise),
        ...(cap.lodgeOutstationDailyCapPaise !== undefined ? { lodgeOutstationDailyCapPaise } : {}),
      };
    });

    const employeeSiteAllowance: CompanyClaimsSettings['employeeSiteAllowance'] = {};
    const rawSiteAllow =
      raw.employeeSiteAllowance && typeof raw.employeeSiteAllowance === 'object'
        ? raw.employeeSiteAllowance
        : defaults.employeeSiteAllowance;
    Object.entries(rawSiteAllow || {}).forEach(([empId, cfg]) => {
      const dailyRatePaise = readClaimAmountPaise(cfg, 'dailyRatePaise', 'dailyRate');
      employeeSiteAllowance[empId] = {
        ...cfg,
        dailyRate: fromPaise(dailyRatePaise),
        ...(cfg.dailyRatePaise !== undefined ? { dailyRatePaise } : {}),
      };
    });

    return {
      ...defaults,
      ...raw,
      companyId,
      ownBikeRatePerKm: fromPaise(ownBikeRatePerKmPaise),
      ...(raw.ownBikeRatePerKmPaise !== undefined ? { ownBikeRatePerKmPaise } : {}),
      mealReceiptRequiredAbove: fromPaise(mealReceiptRequiredAbovePaise),
      ...(raw.mealReceiptRequiredAbovePaise !== undefined ? { mealReceiptRequiredAbovePaise } : {}),
      categories,
      designationCaps,
      employeeSiteAllowance,
      lateSubmissionExceptions: Array.isArray(raw.lateSubmissionExceptions)
        ? raw.lateSubmissionExceptions
        : defaults.lateSubmissionExceptions,
    };
  },

  async getClaimsSettings(
    companyId: string = DEFAULT_COMPANY_ID
  ): Promise<CompanyClaimsSettings> {
    const firestore = getFirestoreDb();
    if (!firestore || !companyId) {
      return buildDefaultClaimsSettings(companyId);
    }
    const snap = await getDoc(doc(firestore, 'companies', companyId, 'claims_settings', 'config'));
    return this._normalizeClaimsSettings(
      companyId,
      snap.exists() ? (snap.data() as Partial<CompanyClaimsSettings>) : null
    );
  },

  // Direct client writes to claims_settings are locked in Firestore rules; use updateClaimsSettingsApi.

  subscribeToClaimsSettings(
    companyId: string,
    callback: (settings: CompanyClaimsSettings) => void
  ): () => void {
    const firestore = getFirestoreDb();
    if (!firestore || !companyId) return () => {};
    return onSnapshot(
      doc(firestore, 'companies', companyId, 'claims_settings', 'config'),
      (snap) => {
        if (snap.exists()) {
          callback(
            this._normalizeClaimsSettings(companyId, snap.data() as Partial<CompanyClaimsSettings>)
          );
        }
      },
      (err) => console.warn('Firestore claims_settings listener error:', err)
    );
  },

  // -------------------------------------------------------------
  // ROLE-SCOPED READS & SUBSCRIPTIONS (CLM-02, CLM-06 & S2.4)
  // -------------------------------------------------------------
  getClaims(scope: ClaimsAccessScope, options?: ClaimsQueryOptions): Promise<MonthlyClaim[]> {
    const constraints: QueryConstraint[] = [];
    if (options?.startMonthKey) constraints.push(where('claimMonthKey', '>=', options.startMonthKey));
    if (options?.endMonthKey) constraints.push(where('claimMonthKey', '<=', options.endMonthKey));
    if (options?.startMonthKey || options?.endMonthKey) {
      constraints.push(orderBy('claimMonthKey', 'asc'));
    }
    constraints.push(orderBy(documentId(), 'asc'));
    return fetchScopedCollection<MonthlyClaim>(
      'claims',
      scope,
      true,
      [{ key: 'claims_hist', constraints }],
      options
    );
  },

  subscribeToClaims(
    scope: ClaimsAccessScope,
    callback: (claims: MonthlyClaim[]) => void,
    options?: ClaimsQueryOptions
  ): () => void {
    const recentMonthKey = options?.recentMonthKey || getRecentClaimsMonthKey(3);
    return subscribeScopedCollection<MonthlyClaim>(
      'claims',
      scope,
      callback,
      true,
      [
        { key: 'claims_recent', constraints: [where('claimMonthKey', '>=', recentMonthKey)] },
        {
          key: 'claims_unresolved',
          constraints: [
            where('status', 'in', [
              'Draft',
              'Submitted',
              'Pending',
              'Returned',
              'Manager Approved',
              'Pending Admin Review',
              'Partially Approved',
              'Approved',
              'Awaiting Payment',
              'Partially Paid',
            ]),
          ],
        },
      ],
      options
    );
  },

  async getClaimRevisions(
    scope: ClaimsAccessScope,
    claimId: string,
    options?: ClaimsQueryOptions
  ): Promise<ClaimRevision[]> {
    const firestore = options?.dbOverride || getFirestoreDb();
    if (!firestore || !scope.companyId || !claimId) return [];
    const colRef = collection(firestore, 'companies', scope.companyId, 'claims', claimId, 'revisions');
    const res = await fetchPaginatedClaimsQuery<ClaimRevision>(
      colRef,
      [orderBy('version', 'desc'), orderBy(documentId(), 'asc')],
      {
        fromServer: Boolean(options?.throwOnError),
        pageSize: options?.pageSize ?? CLAIMS_REVISIONS_PAGE_SIZE,
        maxPages: options?.maxPages,
        signal: options?.signal,
      }
    );
    options?.onStats?.({ pagesFetched: res.pagesFetched, totalDocsFetched: res.totalDocsFetched });
    return mergeQueryBucketsById<ClaimRevision>(
      { rev: res.items },
      {
        companyId: scope.companyId,
        sortFn: (a, b) => (b.version || 0) - (a.version || 0),
      }
    );
  },

  async getClaimAuditLogs(
    scope: ClaimsAccessScope,
    claimId: string,
    options?: ClaimsQueryOptions
  ): Promise<ClaimAuditLog[]> {
    const firestore = options?.dbOverride || getFirestoreDb();
    if (!firestore || !scope.companyId || !claimId) return [];
    const colRef = collection(firestore, 'companies', scope.companyId, 'claims', claimId, 'audit_logs');
    const res = await fetchPaginatedClaimsQuery<ClaimAuditLog>(
      colRef,
      [orderBy('timestamp', 'desc'), orderBy(documentId(), 'asc')],
      {
        fromServer: Boolean(options?.throwOnError),
        pageSize: options?.pageSize ?? CLAIMS_OPERATIONAL_PAGE_SIZE,
        maxPages: options?.maxPages,
        signal: options?.signal,
      }
    );
    options?.onStats?.({ pagesFetched: res.pagesFetched, totalDocsFetched: res.totalDocsFetched });
    return mergeQueryBucketsById<ClaimAuditLog>(
      { audit: res.items },
      {
        companyId: scope.companyId,
        sortFn: (a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''),
      }
    );
  },

  getOperationalAdvances(
    scope: ClaimsAccessScope,
    options?: ClaimsQueryOptions
  ): Promise<SiteAdvance[]> {
    const rollingStart =
      options?.rollingStartDate ||
      new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    return fetchScopedCollection<SiteAdvance>(
      'advances',
      scope,
      true,
      [
        { key: 'adv_active', constraints: [where('settlementStatus', '==', 'Active')] },
        { key: 'adv_partial', constraints: [where('settlementStatus', '==', 'Partially Settled')] },
        {
          key: 'adv_recent',
          constraints: [
            where('issuedDate', '>=', rollingStart),
            orderBy('issuedDate', 'desc'),
            orderBy(documentId(), 'asc'),
          ],
        },
      ],
      options
    );
  },

  getAdvances(scope: ClaimsAccessScope, options?: ClaimsQueryOptions): Promise<SiteAdvance[]> {
    const constraints: QueryConstraint[] = [];
    if (options?.startDate) constraints.push(where('issuedDate', '>=', options.startDate));
    if (options?.endDate) constraints.push(where('issuedDate', '<=', options.endDate));
    constraints.push(orderBy('issuedDate', 'desc'), orderBy(documentId(), 'asc'));
    return fetchScopedCollection<SiteAdvance>(
      'advances',
      scope,
      true,
      [{ key: 'adv_hist', constraints }],
      options
    );
  },

  subscribeToAdvances(
    scope: ClaimsAccessScope,
    callback: (advances: SiteAdvance[]) => void,
    options?: ClaimsQueryOptions
  ): () => void {
    return subscribeScopedCollection<SiteAdvance>('advances', scope, callback, true, undefined, options);
  },

  getOperationalPayments(
    scope: ClaimsAccessScope,
    options?: ClaimsQueryOptions
  ): Promise<ClaimPayment[]> {
    return fetchScopedCollection<ClaimPayment>(
      'claim_payments',
      scope,
      true,
      [{ key: 'pay_recent', constraints: [orderBy('paidAt', 'desc'), orderBy(documentId(), 'asc')] }],
      {
        ...options,
        pageSize: options?.pageSize ?? CLAIMS_OPERATIONAL_PAGE_SIZE,
        maxPages: options?.maxPages ?? 1,
      }
    );
  },

  getPayments(scope: ClaimsAccessScope, options?: ClaimsQueryOptions): Promise<ClaimPayment[]> {
    const constraints: QueryConstraint[] = [];
    if (options?.startMonthKey) {
      constraints.push(where('claimMonthKey', '>=', options.startMonthKey));
      if (options?.endMonthKey) constraints.push(where('claimMonthKey', '<=', options.endMonthKey));
      constraints.push(orderBy('claimMonthKey', 'desc'), orderBy(documentId(), 'asc'));
    } else {
      if (options?.startDate) constraints.push(where('paidAt', '>=', options.startDate));
      if (options?.endDate) constraints.push(where('paidAt', '<=', options.endDate));
      constraints.push(orderBy('paidAt', 'desc'), orderBy(documentId(), 'asc'));
    }
    return fetchScopedCollection<ClaimPayment>(
      'claim_payments',
      scope,
      true,
      [{ key: 'pay_hist', constraints }],
      options
    );
  },

  subscribeToPayments(
    scope: ClaimsAccessScope,
    callback: (payments: ClaimPayment[]) => void,
    options?: ClaimsQueryOptions
  ): () => void {
    return subscribeScopedCollection<ClaimPayment>('claim_payments', scope, callback, true, undefined, options);
  },

  getOperationalSiteAllowanceRuns(
    scope: ClaimsAccessScope,
    options?: ClaimsQueryOptions
  ): Promise<SiteAllowanceRun[]> {
    return fetchScopedCollection<SiteAllowanceRun>(
      'site_allowance_runs',
      scope,
      true,
      [{ key: 'sa_recent', constraints: [orderBy('claimMonthKey', 'desc'), orderBy(documentId(), 'asc')] }],
      {
        ...options,
        pageSize: options?.pageSize ?? CLAIMS_OPERATIONAL_PAGE_SIZE,
        maxPages: options?.maxPages ?? 1,
      }
    );
  },

  getSiteAllowanceRuns(
    scope: ClaimsAccessScope,
    options?: ClaimsQueryOptions
  ): Promise<SiteAllowanceRun[]> {
    const constraints: QueryConstraint[] = [];
    if (options?.startMonthKey) constraints.push(where('claimMonthKey', '>=', options.startMonthKey));
    if (options?.endMonthKey) constraints.push(where('claimMonthKey', '<=', options.endMonthKey));
    constraints.push(orderBy('claimMonthKey', 'desc'), orderBy(documentId(), 'asc'));
    return fetchScopedCollection<SiteAllowanceRun>(
      'site_allowance_runs',
      scope,
      true,
      [{ key: 'sa_hist', constraints }],
      options
    );
  },

  subscribeToSiteAllowanceRuns(
    scope: ClaimsAccessScope,
    callback: (runs: SiteAllowanceRun[]) => void,
    options?: ClaimsQueryOptions
  ): () => void {
    return subscribeScopedCollection<SiteAllowanceRun>('site_allowance_runs', scope, callback, true, undefined, options);
  },
};
