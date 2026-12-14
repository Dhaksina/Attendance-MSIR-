import {
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  where,
} from 'firebase/firestore';
import { getFirestoreDb } from '../lib/firebase';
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

function chunkIds(ids: string[], size: number = 10): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += size) {
    chunks.push(ids.slice(i, i + size));
  }
  return chunks;
}

async function fetchScopedCollection<T extends { id?: string }>(
  collectionName: string,
  scope: ClaimsAccessScope,
  includeManagerIdField: boolean = false
): Promise<T[]> {
  const firestore = getFirestoreDb();
  if (!firestore || !scope.companyId || !scope.employeeId) return [];
  const colRef = collection(firestore, 'companies', scope.companyId, collectionName);

  if (scope.role === 'admin') {
    const snap = await getDocs(colRef);
    return snap.docs.map((d) => ({ id: d.id, ...d.data() } as T));
  }

  if (scope.role === 'manager') {
    const targetIds = getTargetManagerEmployeeIds(scope);
    const idChunks = chunkIds(targetIds, 10);
    const queries = idChunks.map((chunk) =>
      getDocs(query(colRef, where('employeeId', 'in', chunk)))
    );
    if (includeManagerIdField) {
      queries.push(getDocs(query(colRef, where('managerEmployeeId', '==', scope.employeeId))));
    }
    const snaps = await Promise.all(queries);
    const merged = new Map<string, T>();
    snaps.forEach((snap) =>
      snap.docs.forEach((d) => merged.set(d.id, { id: d.id, ...d.data() } as T))
    );
    return Array.from(merged.values());
  }

  const snap = await getDocs(query(colRef, where('employeeId', '==', scope.employeeId)));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() } as T));
}

function subscribeScopedCollection<T extends { id?: string }>(
  collectionName: string,
  scope: ClaimsAccessScope,
  callback: (items: T[]) => void,
  includeManagerIdField: boolean = false
): () => void {
  const firestore = getFirestoreDb();
  if (!firestore || !scope.companyId || !scope.employeeId) return () => {};
  const colRef = collection(firestore, 'companies', scope.companyId, collectionName);

  if (scope.role === 'admin') {
    return onSnapshot(
      colRef,
      (snap) => callback(snap.docs.map((d) => ({ id: d.id, ...d.data() } as T))),
      (err) => console.warn(`Scoped ${collectionName} listener error:`, err)
    );
  }

  if (scope.role === 'manager') {
    const targetIds = getTargetManagerEmployeeIds(scope);
    const idChunks = chunkIds(targetIds, 10);
    const buckets = new Map<string, Map<string, T>>();

    const emit = () => {
      const combined = new Map<string, T>();
      buckets.forEach((bucket) => bucket.forEach((val, id) => combined.set(id, val)));
      callback(Array.from(combined.values()));
    };

    const unsubs: Array<() => void> = [];
    idChunks.forEach((chunk, idx) => {
      const key = `chunk_${idx}`;
      buckets.set(key, new Map());
      unsubs.push(
        onSnapshot(
          query(colRef, where('employeeId', 'in', chunk)),
          (snap) => {
            const m = new Map<string, T>();
            snap.docs.forEach((d) => m.set(d.id, { id: d.id, ...d.data() } as T));
            buckets.set(key, m);
            emit();
          },
          (err) => console.warn(`Scoped manager ${collectionName} listener error:`, err)
        )
      );
    });

    if (includeManagerIdField) {
      const mgrKey = 'mgr_field';
      buckets.set(mgrKey, new Map());
      unsubs.push(
        onSnapshot(
          query(colRef, where('managerEmployeeId', '==', scope.employeeId)),
          (snap) => {
            const m = new Map<string, T>();
            snap.docs.forEach((d) => m.set(d.id, { id: d.id, ...d.data() } as T));
            buckets.set(mgrKey, m);
            emit();
          },
          (err) => console.warn(`Scoped manager-id ${collectionName} listener error:`, err)
        )
      );
    }

    return () => unsubs.forEach((u) => u());
  }

  return onSnapshot(
    query(colRef, where('employeeId', '==', scope.employeeId)),
    (snap) => callback(snap.docs.map((d) => ({ id: d.id, ...d.data() } as T))),
    (err) => console.warn(`Scoped employee ${collectionName} listener error:`, err)
  );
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
    return {
      ...defaults,
      ...raw,
      companyId,
      categories: Array.isArray(raw.categories) ? raw.categories : defaults.categories,
      designationCaps: Array.isArray(raw.designationCaps)
        ? raw.designationCaps
        : defaults.designationCaps,
      employeeSiteAllowance:
        raw.employeeSiteAllowance && typeof raw.employeeSiteAllowance === 'object'
          ? raw.employeeSiteAllowance
          : defaults.employeeSiteAllowance,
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
  // ROLE-SCOPED READS & SUBSCRIPTIONS (CLM-02 & CLM-06)
  // -------------------------------------------------------------
  getClaims(scope: ClaimsAccessScope): Promise<MonthlyClaim[]> {
    return fetchScopedCollection<MonthlyClaim>('claims', scope, true);
  },

  subscribeToClaims(
    scope: ClaimsAccessScope,
    callback: (claims: MonthlyClaim[]) => void
  ): () => void {
    return subscribeScopedCollection<MonthlyClaim>('claims', scope, callback, true);
  },

  async getClaimRevisions(scope: ClaimsAccessScope, claimId: string): Promise<ClaimRevision[]> {
    const firestore = getFirestoreDb();
    if (!firestore || !scope.companyId || !claimId) return [];
    const snap = await getDocs(
      collection(firestore, 'companies', scope.companyId, 'claims', claimId, 'revisions')
    );
    return snap.docs
      .map((d) => d.data() as ClaimRevision)
      .sort((a, b) => (b.version || 0) - (a.version || 0));
  },

  async getClaimAuditLogs(scope: ClaimsAccessScope, claimId: string): Promise<ClaimAuditLog[]> {
    const firestore = getFirestoreDb();
    if (!firestore || !scope.companyId || !claimId) return [];
    const snap = await getDocs(
      collection(firestore, 'companies', scope.companyId, 'claims', claimId, 'audit_logs')
    );
    return snap.docs
      .map((d) => d.data() as ClaimAuditLog)
      .sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''));
  },

  getAdvances(scope: ClaimsAccessScope): Promise<SiteAdvance[]> {
    return fetchScopedCollection<SiteAdvance>('advances', scope, true);
  },

  subscribeToAdvances(
    scope: ClaimsAccessScope,
    callback: (advances: SiteAdvance[]) => void
  ): () => void {
    return subscribeScopedCollection<SiteAdvance>('advances', scope, callback, true);
  },

  getPayments(scope: ClaimsAccessScope): Promise<ClaimPayment[]> {
    return fetchScopedCollection<ClaimPayment>('claim_payments', scope, true);
  },

  subscribeToPayments(
    scope: ClaimsAccessScope,
    callback: (payments: ClaimPayment[]) => void
  ): () => void {
    return subscribeScopedCollection<ClaimPayment>('claim_payments', scope, callback, true);
  },

  getSiteAllowanceRuns(scope: ClaimsAccessScope): Promise<SiteAllowanceRun[]> {
    return fetchScopedCollection<SiteAllowanceRun>('site_allowance_runs', scope, true);
  },

  subscribeToSiteAllowanceRuns(
    scope: ClaimsAccessScope,
    callback: (runs: SiteAllowanceRun[]) => void
  ): () => void {
    return subscribeScopedCollection<SiteAllowanceRun>('site_allowance_runs', scope, callback, true);
  },
};
