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
import { getFirestoreDb, isFirebaseConfigured } from '../lib/firebase';
import { updateAttendanceSettingsApi } from './authApi';
import { DEFAULT_WEEKLY_OFF_DAYS } from '../utils/dateUtils';
import { mergeQueryBucketsById } from '../utils/queryHelpers';
import { AttendanceCalendarPolicyConfig } from '../utils/monthlyAttendanceReport';
import {
  CompanyHolidayConfig,
  CompOffCredit,
  CompOffPayout,
  DailyAttendanceRecord,
  EmployeeDirectoryItem,
  EmployeeLeaveBalanceBreakdown,
  LeaveRequest,
  RegularizationRequest,
  UserRole,
} from '../types';

export type DatabaseProvider = 'firebase' | 'offline';

export interface DatabaseStatus {
  connected: boolean;
  provider: DatabaseProvider;
  name: string;
  details?: string;
}

export interface ScopedQueryScope {
  companyId: string;
  role: UserRole;
  employeeId: string;
}

export interface OperationalSubscriptionOptions {
  rollingStartDate?: string;
  todayOnlyDate?: string;
  pageSize?: number;
  dbOverride?: Firestore;
  onError?: (err: Error) => void;
}

export const HISTORICAL_PAGE_SIZE = 500;

export interface HistoricalPaginationStats {
  pagesFetched: number;
  totalDocsFetched: number;
}

export interface HistoricalRangeOptions {
  startDate?: string;
  endDate?: string;
  dbOverride?: Firestore;
  throwOnError?: boolean;
  pageSize?: number;
  signal?: AbortSignal;
  onStats?: (stats: HistoricalPaginationStats) => void;
}

async function fetchPaginatedQuery<T extends { id?: string; companyId?: string }>(
  colRef: ReturnType<typeof collection>,
  constraints: QueryConstraint[],
  options?: {
    fromServer?: boolean;
    pageSize?: number;
    signal?: AbortSignal;
  }
): Promise<{ items: T[]; pagesFetched: number; totalDocsFetched: number }> {
  const runGet = options?.fromServer ? getDocsFromServer : getDocs;
  const pageSize =
    typeof options?.pageSize === 'number' && options.pageSize > 0
      ? Math.floor(options.pageSize)
      : HISTORICAL_PAGE_SIZE;

  const items: T[] = [];
  let lastDoc: QueryDocumentSnapshot | null = null;
  let pagesFetched = 0;
  let totalDocsFetched = 0;

  while (true) {
    if (options?.signal?.aborted) {
      throw new DOMException('Historical query cancelled', 'AbortError');
    }
    const q: Query = lastDoc
      ? query(colRef, ...constraints, startAfter(lastDoc), limit(pageSize))
      : query(colRef, ...constraints, limit(pageSize));

    const snap: QuerySnapshot = await runGet(q);
    pagesFetched += 1;
    totalDocsFetched += snap.docs.length;

    if (options?.signal?.aborted) {
      throw new DOMException('Historical query cancelled', 'AbortError');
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

async function fetchScopedCollection<T extends { id?: string; companyId?: string }>(
  colRef: ReturnType<typeof collection>,
  scope: ScopedQueryScope,
  extraConstraints: QueryConstraint[],
  options?: {
    fromServer?: boolean;
    pageSize?: number;
    signal?: AbortSignal;
    onStats?: (stats: HistoricalPaginationStats) => void;
  }
): Promise<T[]> {
  if (scope.role === 'admin') {
    const res = await fetchPaginatedQuery<T>(colRef, extraConstraints, options);
    options?.onStats?.({ pagesFetched: res.pagesFetched, totalDocsFetched: res.totalDocsFetched });
    return mergeQueryBucketsById<T>({ admin: res.items }, { companyId: scope.companyId });
  }
  if (scope.role === 'manager') {
    const [teamRes, selfRes] = await Promise.all([
      fetchPaginatedQuery<T>(
        colRef,
        [where('managerEmployeeId', '==', scope.employeeId), ...extraConstraints],
        options
      ),
      fetchPaginatedQuery<T>(
        colRef,
        [where('employeeId', '==', scope.employeeId), ...extraConstraints],
        options
      ),
    ]);
    options?.onStats?.({
      pagesFetched: teamRes.pagesFetched + selfRes.pagesFetched,
      totalDocsFetched: teamRes.totalDocsFetched + selfRes.totalDocsFetched,
    });
    return mergeQueryBucketsById<T>(
      { self: selfRes.items, team: teamRes.items },
      { companyId: scope.companyId }
    );
  }
  const res = await fetchPaginatedQuery<T>(
    colRef,
    [where('employeeId', '==', scope.employeeId), ...extraConstraints],
    options
  );
  options?.onStats?.({ pagesFetched: res.pagesFetched, totalDocsFetched: res.totalDocsFetched });
  return mergeQueryBucketsById<T>({ self: res.items }, { companyId: scope.companyId });
}

function subscribeMultiQuery<T extends { id?: string; companyId?: string }>(
  queries: Array<{ key: string; q: Query }>,
  companyId: string,
  callback: (items: T[]) => void,
  onError?: (err: Error) => void,
  sortFn?: (a: T, b: T) => number
): () => void {
  const buckets: Record<string, T[]> = {};
  let unsubscribed = false;

  const unsubs = queries.map(({ key, q }) =>
    onSnapshot(
      q,
      (snap) => {
        if (unsubscribed) return;
        buckets[key] = snap.docs.map((d) => ({ id: d.id, ...(d.data() as T) }));
        callback(mergeQueryBucketsById(buckets, { companyId, sortFn }));
      },
      (err) => {
        console.warn(`Listener error (${key}):`, err);
        if (!unsubscribed && onError) {
          onError(err instanceof Error ? err : new Error(String(err)));
        }
      }
    )
  );

  return () => {
    unsubscribed = true;
    unsubs.forEach((u) => u());
  };
}

const sanitizeForFirestore = <T extends Record<string, any>>(obj: T): Record<string, any> => {
  const clean: Record<string, any> = {};
  Object.keys(obj).forEach((key) => {
    const val = obj[key];
    if (val !== undefined && key !== 'password' && key !== 'internalAuthEmail') {
      if (val !== null && typeof val === 'object' && !Array.isArray(val) && !(val instanceof Date)) {
        clean[key] = sanitizeForFirestore(val);
      } else {
        clean[key] = val;
      }
    }
  });
  return clean;
};

const mergeById = <T extends { id?: string; employeeId?: string }>(lists: T[][]): T[] => {
  const map = new Map<string, T>();
  for (const list of lists) {
    for (const item of list) {
      const key = item.id || item.employeeId;
      if (key) {
        map.set(key, item);
      }
    }
  }
  return Array.from(map.values());
};

export const dbService = {
  getStatus(): DatabaseStatus {
    if (isFirebaseConfigured()) {
      return {
        connected: true,
        provider: 'firebase',
        name: 'Firebase Firestore (Multi-Tenant Auth Secured)',
        details: 'Connected to tenant-isolated Cloud Firestore with Firebase Auth enforcement.',
      };
    }
    return {
      connected: false,
      provider: 'offline',
      name: 'Disconnected',
      details: 'Firebase SDK configuration missing.',
    };
  },

  async testConnection(scope?: ScopedQueryScope): Promise<{ success: boolean; provider: string; message: string; count?: number }> {
    const firestore = getFirestoreDb();
    if (!firestore) {
      return { success: false, provider: 'Firebase', message: 'Firebase SDK not initialized.' };
    }
    if (!scope?.companyId || !scope?.employeeId) {
      return { success: false, provider: 'Firebase Firestore', message: 'Authenticated session required to test company connection.' };
    }
    try {
      const snap = await getDoc(doc(firestore, 'companies', scope.companyId, 'employees', scope.employeeId));
      return {
        success: snap.exists(),
        provider: 'Firebase Firestore',
        message: snap.exists()
          ? `Authenticated connection verified for ${scope.companyId} (${scope.employeeId}).`
          : 'Authenticated, but employee profile missing.',
        count: snap.exists() ? 1 : 0,
      };
    } catch (err: any) {
      return {
        success: false,
        provider: 'Firebase Firestore',
        message: err?.message || 'Permission denied by Firestore security rules.',
      };
    }
  },

  async getEmployees(scope: ScopedQueryScope): Promise<EmployeeDirectoryItem[]> {
    const db = getFirestoreDb();
    if (!db || !scope.companyId || !scope.employeeId) return [];

    try {
      const colRef = collection(db, 'companies', scope.companyId, 'employees');
      if (scope.role === 'admin') {
        const snap = await getDocs(colRef);
        return snap.docs.map((d) => ({ ...d.data(), id: d.id } as EmployeeDirectoryItem));
      }

      if (scope.role === 'manager') {
        const [teamSnap, selfSnap] = await Promise.all([
          getDocs(query(colRef, where('managerEmployeeId', '==', scope.employeeId))),
          getDoc(doc(colRef, scope.employeeId)),
        ]);
        const list = teamSnap.docs.map((d) => ({ ...d.data(), id: d.id } as EmployeeDirectoryItem));
        if (selfSnap.exists()) {
          list.unshift({ ...selfSnap.data(), id: selfSnap.id } as EmployeeDirectoryItem);
        }
        return mergeById([list]);
      }

      const selfSnap = await getDoc(doc(colRef, scope.employeeId));
      return selfSnap.exists() ? [{ ...selfSnap.data(), id: selfSnap.id } as EmployeeDirectoryItem] : [];
    } catch (err) {
      console.warn('Scoped getEmployees notice:', err);
      return [];
    }
  },

  subscribeToEmployees(
    scope: ScopedQueryScope,
    callback: (employees: EmployeeDirectoryItem[]) => void,
    options?: { dbOverride?: Firestore; onError?: (err: Error) => void }
  ): () => void {
    const db = options?.dbOverride || getFirestoreDb();
    if (!db || !scope.companyId || !scope.employeeId) return () => {};
    const colRef = collection(db, 'companies', scope.companyId, 'employees');
    const handleErr = (label: string) => (err: unknown) => {
      console.warn(`${label}:`, err);
      options?.onError?.(err instanceof Error ? err : new Error(String(err)));
    };

    if (scope.role === 'admin') {
      return onSnapshot(
        colRef,
        (snap) => callback(snap.docs.map((d) => ({ ...d.data(), id: d.id } as EmployeeDirectoryItem))),
        handleErr('Employees listener error')
      );
    }

    if (scope.role === 'manager') {
      let teamList: EmployeeDirectoryItem[] = [];
      let selfItem: EmployeeDirectoryItem | null = null;
      const emit = () => {
        callback(mergeById([selfItem ? [selfItem] : [], teamList]));
      };

      const unsubTeam = onSnapshot(
        query(colRef, where('managerEmployeeId', '==', scope.employeeId)),
        (snap) => {
          teamList = snap.docs.map((d) => ({ ...d.data(), id: d.id } as EmployeeDirectoryItem));
          emit();
        },
        handleErr('Manager team listener error')
      );
      const unsubSelf = onSnapshot(
        doc(colRef, scope.employeeId),
        (snap) => {
          selfItem = snap.exists() ? ({ ...snap.data(), id: snap.id } as EmployeeDirectoryItem) : null;
          emit();
        },
        handleErr('Manager self listener error')
      );

      return () => {
        unsubTeam();
        unsubSelf();
      };
    }

    return onSnapshot(
      doc(colRef, scope.employeeId),
      (snap) => callback(snap.exists() ? [snap.data() as EmployeeDirectoryItem] : []),
      handleErr('Self employee listener error')
    );
  },

  async getAttendanceRecords(
    scope: ScopedQueryScope,
    options?: HistoricalRangeOptions
  ): Promise<DailyAttendanceRecord[]> {
    const db = options?.dbOverride || getFirestoreDb();
    if (!db || !scope.companyId || !scope.employeeId) return [];
    try {
      const colRef = collection(db, 'companies', scope.companyId, 'attendance');
      const constraints: QueryConstraint[] = [];
      if (options?.startDate) constraints.push(where('date', '>=', options.startDate));
      if (options?.endDate) constraints.push(where('date', '<=', options.endDate));
      if (options?.startDate || options?.endDate) {
        constraints.push(orderBy('date', 'asc'));
      }
      constraints.push(orderBy(documentId(), 'asc'));
      return await fetchScopedCollection<DailyAttendanceRecord>(colRef, scope, constraints, {
        fromServer: Boolean(options?.throwOnError),
        pageSize: options?.pageSize,
        signal: options?.signal,
        onStats: options?.onStats,
      });
    } catch (err) {
      console.warn('Scoped getAttendanceRecords notice:', err);
      if (options?.throwOnError) throw err;
      return [];
    }
  },

  subscribeToAttendance(
    scope: ScopedQueryScope,
    callback: (records: DailyAttendanceRecord[]) => void,
    options?: OperationalSubscriptionOptions
  ): () => void {
    const db = options?.dbOverride || getFirestoreDb();
    if (!db || !scope.companyId || !scope.employeeId) return () => {};
    const colRef = collection(db, 'companies', scope.companyId, 'attendance');
    const constraints: QueryConstraint[] = options?.rollingStartDate
      ? [where('date', '>=', options.rollingStartDate)]
      : [];

    const queries: Array<{ key: string; q: Query }> =
      scope.role === 'admin'
        ? [
            {
              key: 'att_admin',
              q: options?.todayOnlyDate
                ? query(colRef, where('date', '==', options.todayOnlyDate))
                : constraints.length
                  ? query(colRef, ...constraints)
                  : colRef,
            },
          ]
        : scope.role === 'manager'
          ? [
              { key: 'att_self', q: query(colRef, where('employeeId', '==', scope.employeeId), ...constraints) },
              { key: 'att_team', q: query(colRef, where('managerEmployeeId', '==', scope.employeeId), ...constraints) },
            ]
          : [{ key: 'att_self', q: query(colRef, where('employeeId', '==', scope.employeeId), ...constraints) }];

    return subscribeMultiQuery<DailyAttendanceRecord>(
      queries,
      scope.companyId,
      callback,
      options?.onError,
      (a, b) => String(b.date || '').localeCompare(String(a.date || '')) || String(a.id || '').localeCompare(String(b.id || ''))
    );
  },

  async getLeaveRequests(
    scope: ScopedQueryScope,
    options?: HistoricalRangeOptions
  ): Promise<LeaveRequest[]> {
    const db = options?.dbOverride || getFirestoreDb();
    if (!db || !scope.companyId || !scope.employeeId) return [];
    try {
      const colRef = collection(db, 'companies', scope.companyId, 'leave_requests');
      const constraints: QueryConstraint[] = options?.startDate
        ? [where('toDate', '>=', options.startDate), orderBy('toDate', 'asc'), orderBy(documentId(), 'asc')]
        : [orderBy(documentId(), 'asc')];
      const list = await fetchScopedCollection<LeaveRequest>(colRef, scope, constraints, {
        fromServer: Boolean(options?.throwOnError),
        pageSize: options?.pageSize,
        signal: options?.signal,
        onStats: options?.onStats,
      });
      if (options?.endDate) {
        return list.filter((l) => !l.fromDate || l.fromDate <= options.endDate!);
      }
      return list;
    } catch (err) {
      console.warn('Scoped getLeaveRequests notice:', err);
      if (options?.throwOnError) throw err;
      return [];
    }
  },

  subscribeToLeaveRequests(
    scope: ScopedQueryScope,
    callback: (leaves: LeaveRequest[]) => void,
    options?: OperationalSubscriptionOptions
  ): () => void {
    const db = options?.dbOverride || getFirestoreDb();
    if (!db || !scope.companyId || !scope.employeeId) return () => {};
    const colRef = collection(db, 'companies', scope.companyId, 'leave_requests');

    const buildScoped = (keyPrefix: string, extra: QueryConstraint[]): Array<{ key: string; q: Query }> => {
      if (scope.role === 'admin') {
        return [{ key: `${keyPrefix}_admin`, q: extra.length ? query(colRef, ...extra) : colRef }];
      }
      if (scope.role === 'manager') {
        return [
          { key: `${keyPrefix}_self`, q: query(colRef, where('employeeId', '==', scope.employeeId), ...extra) },
          { key: `${keyPrefix}_team`, q: query(colRef, where('managerEmployeeId', '==', scope.employeeId), ...extra) },
        ];
      }
      return [{ key: `${keyPrefix}_self`, q: query(colRef, where('employeeId', '==', scope.employeeId), ...extra) }];
    };

    const queries = options?.rollingStartDate
      ? [
          // Query A: overlap-safe rolling window (captures leaves starting before rollingStartDate)
          ...buildScoped('leave_recent', [where('toDate', '>=', options.rollingStartDate)]),
          // Query B: age-independent Pending approvals queue
          ...buildScoped('leave_pending', [where('status', '==', 'Pending')]),
        ]
      : buildScoped('leave_all', []);

    return subscribeMultiQuery<LeaveRequest>(
      queries,
      scope.companyId,
      callback,
      options?.onError,
      (a, b) =>
        String(b.appliedDate || b.fromDate || '').localeCompare(String(a.appliedDate || a.fromDate || '')) ||
        String(a.id || '').localeCompare(String(b.id || ''))
    );
  },

  async getLeaveBalances(
    companyId: string,
    role: UserRole,
    employeeId: string,
    teamEmployeeIds: string[] = []
  ): Promise<Record<string, EmployeeLeaveBalanceBreakdown>> {
    const db = getFirestoreDb();
    if (!db || !companyId || !employeeId) return {};
    try {
      const colRef = collection(db, 'companies', companyId, 'leave_balances');
      if (role === 'admin') {
        const snap = await getDocs(colRef);
        const out: Record<string, EmployeeLeaveBalanceBreakdown> = {};
        snap.docs.forEach((d) => {
          out[d.id] = d.data() as EmployeeLeaveBalanceBreakdown;
        });
        return out;
      }

      const idsToLoad = Array.from(new Set([employeeId, ...teamEmployeeIds].filter(Boolean)));
      const snaps = await Promise.all(idsToLoad.map((id) => getDoc(doc(colRef, id))));
      const out: Record<string, EmployeeLeaveBalanceBreakdown> = {};
      snaps.forEach((s) => {
        if (s.exists()) out[s.id] = s.data() as EmployeeLeaveBalanceBreakdown;
      });
      return out;
    } catch (err) {
      console.warn('Scoped getLeaveBalances notice:', err);
      return {};
    }
  },

  async getEffectiveLeavePolicy(
    companyId: string,
    dateStr: string,
    dbOverride?: Firestore
  ): Promise<import('../types').LeavePolicyConfig | null> {
    const db = dbOverride || getFirestoreDb();
    if (!db || !companyId) return null;
    try {
      const [policySnap, versionsSnap] = await Promise.all([
        getDoc(doc(db, 'companies', companyId, 'settings', 'leave_policy')),
        getDocs(
          query(
            collection(db, 'companies', companyId, 'settings', 'leave_policy', 'versions'),
            orderBy('createdAt', 'desc'),
            limit(50)
          )
        ),
      ]);
      const versions = versionsSnap.docs.map(
        (d) => d.data() as import('../types').LeavePolicyVersionSnapshot
      );
      const matching = versions
        .filter((v) => v?.policy && String(v.effectiveFrom || '') <= dateStr)
        .sort(
          (a, b) =>
            String(b.effectiveFrom || '').localeCompare(String(a.effectiveFrom || '')) ||
            String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
        );
      if (matching.length > 0) return matching[0].policy;
      if (policySnap.exists()) {
        const active = policySnap.data() as import('../types').LeavePolicyConfig;
        if (active?.effectiveFrom && active.effectiveFrom <= dateStr) {
          return active;
        }
      }
      return null;
    } catch {
      return null;
    }
  },

  async getLeaveLedger(
    companyId: string,
    scope: ScopedQueryScope,
    maxEntries = 100,
    dbOverride?: Firestore
  ): Promise<import('../types').LeaveLedgerEntry[]> {
    const db = dbOverride || getFirestoreDb();
    if (!db || !companyId || !scope.employeeId) return [];
    try {
      const colRef = collection(db, 'companies', companyId, 'leave_ledger');
      if (scope.role === 'admin') {
        const snap = await getDocs(query(colRef, orderBy('createdAt', 'desc'), limit(maxEntries)));
        return snap.docs.map((d) => d.data() as import('../types').LeaveLedgerEntry);
      }
      const snap = await getDocs(
        query(
          colRef,
          where('employeeId', '==', scope.employeeId),
          orderBy('createdAt', 'desc'),
          limit(maxEntries)
        )
      );
      return snap.docs.map((d) => d.data() as import('../types').LeaveLedgerEntry);
    } catch (err) {
      console.warn('Scoped getLeaveLedger notice:', err);
      return [];
    }
  },

  async getRegularizationRequests(
    scope: ScopedQueryScope,
    options?: HistoricalRangeOptions
  ): Promise<RegularizationRequest[]> {
    const db = options?.dbOverride || getFirestoreDb();
    if (!db || !scope.companyId || !scope.employeeId) return [];
    try {
      const colRef = collection(db, 'companies', scope.companyId, 'regularization_requests');
      const constraints: QueryConstraint[] = [];
      if (options?.startDate) constraints.push(where('date', '>=', options.startDate));
      if (options?.endDate) constraints.push(where('date', '<=', options.endDate));
      if (options?.startDate || options?.endDate) {
        constraints.push(orderBy('date', 'asc'));
      }
      constraints.push(orderBy(documentId(), 'asc'));
      return await fetchScopedCollection<RegularizationRequest>(colRef, scope, constraints, {
        fromServer: Boolean(options?.throwOnError),
        pageSize: options?.pageSize,
        signal: options?.signal,
        onStats: options?.onStats,
      });
    } catch (err) {
      console.warn('Scoped getRegularizationRequests notice:', err);
      if (options?.throwOnError) throw err;
      return [];
    }
  },

  subscribeToRegularizations(
    scope: ScopedQueryScope,
    callback: (regs: RegularizationRequest[]) => void,
    options?: OperationalSubscriptionOptions
  ): () => void {
    const db = options?.dbOverride || getFirestoreDb();
    if (!db || !scope.companyId || !scope.employeeId) return () => {};
    const colRef = collection(db, 'companies', scope.companyId, 'regularization_requests');

    const buildScoped = (keyPrefix: string, extra: QueryConstraint[]): Array<{ key: string; q: Query }> => {
      if (scope.role === 'admin') {
        return [{ key: `${keyPrefix}_admin`, q: extra.length ? query(colRef, ...extra) : colRef }];
      }
      if (scope.role === 'manager') {
        return [
          { key: `${keyPrefix}_self`, q: query(colRef, where('employeeId', '==', scope.employeeId), ...extra) },
          { key: `${keyPrefix}_team`, q: query(colRef, where('managerEmployeeId', '==', scope.employeeId), ...extra) },
        ];
      }
      return [{ key: `${keyPrefix}_self`, q: query(colRef, where('employeeId', '==', scope.employeeId), ...extra) }];
    };

    const queries = options?.rollingStartDate
      ? [
          // Query A: rolling window
          ...buildScoped('reg_recent', [where('date', '>=', options.rollingStartDate)]),
          // Query B: age-independent Pending approvals queue
          ...buildScoped('reg_pending', [where('status', '==', 'Pending')]),
        ]
      : buildScoped('reg_all', []);

    return subscribeMultiQuery<RegularizationRequest>(
      queries,
      scope.companyId,
      callback,
      options?.onError,
      (a, b) =>
        String(b.appliedDate || b.date || '').localeCompare(String(a.appliedDate || a.date || '')) ||
        String(a.id || '').localeCompare(String(b.id || ''))
    );
  },

  subscribeOvertimeRequests(
    scope: ScopedQueryScope & { teamEmployeeIds?: string[] },
    callback: (requests: any[]) => void,
    options?: OperationalSubscriptionOptions
  ): () => void {
    const db = options?.dbOverride || getFirestoreDb();
    if (!db || !scope.companyId || !scope.employeeId) return () => {};
    const colRef = collection(db, 'companies', scope.companyId, 'overtime_requests');

    const queries: Array<{ key: string; q: Query }> = [];
    if (scope.role === 'admin') {
      queries.push({ key: 'ot_admin', q: query(colRef, limit(250)) });
    } else if (scope.role === 'manager') {
      const teamIds = Array.from(new Set([...(scope.teamEmployeeIds || []), scope.employeeId].filter(Boolean)));
      for (let i = 0; i < teamIds.length; i += 10) {
        const chunk = teamIds.slice(i, i + 10);
        queries.push({
          key: `ot_mgr_${i}`,
          q: query(colRef, where('employeeId', 'in', chunk), limit(150)),
        });
      }
    } else {
      queries.push({
        key: 'ot_emp',
        q: query(colRef, where('employeeId', '==', scope.employeeId), limit(100)),
      });
    }

    return subscribeMultiQuery<any>(
      queries,
      scope.companyId,
      callback,
      options?.onError,
      (a: any, b: any) =>
        String(b.date || '').localeCompare(String(a.date || '')) ||
        String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
    );
  },

  async getAttendanceSettings(
    companyId: string,
    dbOverride?: Firestore
  ): Promise<{
    shiftStart: string;
    shiftEnd: string;
    gracePeriodMinutes: number;
    absenceProcessingDelayMinutes: number;
    attendanceGoLiveDate?: string | null;
    attendanceCycleStartDay: number;
    timezone: string;
    policyVersions?: Array<{
      versionId: string;
      effectiveFrom: string;
      shiftStart: string;
      shiftEnd: string;
      gracePeriodMinutes: number;
      absenceProcessingDelayMinutes: number;
      attendanceGoLiveDate?: string | null;
      attendanceCycleStartDay?: number;
      timezone?: string;
      weeklyOffDays: number[];
      holidays: CompanyHolidayConfig[];
      isRetroactive?: boolean;
      retroactiveConfirmed?: boolean;
      changeReason?: string;
      createdAt?: string;
      createdBy?: string;
    }>;
    hasArchivedPolicyVersions?: boolean;
    archivedPolicyVersionsCount?: number;
    earliestInlineEffectiveFrom?: string | null;
    geofenceRadiusMeters: number;
    autoCheckout: boolean;
    weeklyOffDays?: number[];
    holidays?: CompanyHolidayConfig[];
    updatedAt?: string;
    updatedBy?: string;
  } | null> {
    const db = dbOverride || getFirestoreDb();
    if (!db || !companyId) return null;
    const snap = await getDoc(doc(db, 'companies', companyId, 'settings', 'attendance'));
    if (!snap.exists()) return null;
    const d = snap.data();
    const shiftStart = typeof d.shiftStart === 'string' ? d.shiftStart : '09:00';
    const [hh, mm] = shiftStart.split(':').map(Number);
    const startMins = Number.isFinite(hh) && Number.isFinite(mm) ? hh * 60 + mm : 9 * 60;
    const gracePeriodMinutes =
      typeof d.gracePeriodMinutes === 'number' && Number.isFinite(d.gracePeriodMinutes)
        ? d.gracePeriodMinutes
        : typeof d.graceCutoffMinutes === 'number' && Number.isFinite(d.graceCutoffMinutes)
        ? Math.max(0, d.graceCutoffMinutes - startMins)
        : 10;
    const weeklyOffDays = Array.isArray(d.weeklyOffDays)
      ? d.weeklyOffDays.filter((n: any) => Number.isInteger(n) && n >= 0 && n <= 6)
      : undefined;
    const holidays = Array.isArray(d.holidays)
      ? d.holidays
          .filter((h: any) => h && typeof h.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(h.date))
          .map((h: any) => ({
            date: h.date.trim(),
            name: String(h.name || 'Company Holiday').trim(),
            type: (h.type === 'National' || h.type === 'Regional' || h.type === 'Company'
              ? h.type
              : 'Company') as 'National' | 'Regional' | 'Company',
          }))
      : undefined;
    return {
      shiftStart,
      shiftEnd: typeof d.shiftEnd === 'string' ? d.shiftEnd : '17:30',
      gracePeriodMinutes,
      absenceProcessingDelayMinutes:
        typeof d.absenceProcessingDelayMinutes === 'number' && Number.isFinite(d.absenceProcessingDelayMinutes)
          ? Math.min(240, Math.max(0, Math.round(d.absenceProcessingDelayMinutes)))
          : 30,
      attendanceGoLiveDate:
        typeof d.attendanceGoLiveDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d.attendanceGoLiveDate.trim())
          ? d.attendanceGoLiveDate.trim()
          : null,
      attendanceCycleStartDay:
        typeof d.attendanceCycleStartDay === 'number' &&
        Number.isInteger(d.attendanceCycleStartDay) &&
        d.attendanceCycleStartDay >= 1 &&
        d.attendanceCycleStartDay <= 31
          ? d.attendanceCycleStartDay
          : 1,
      timezone:
        typeof d.timezone === 'string' && d.timezone.trim()
          ? d.timezone.trim()
          : 'Asia/Kolkata',
      policyVersions: Array.isArray(d.policyVersions) ? d.policyVersions : [],
      hasArchivedPolicyVersions: Boolean(d.hasArchivedPolicyVersions),
      archivedPolicyVersionsCount:
        typeof d.archivedPolicyVersionsCount === 'number' && Number.isFinite(d.archivedPolicyVersionsCount)
          ? d.archivedPolicyVersionsCount
          : 0,
      earliestInlineEffectiveFrom:
        typeof d.earliestInlineEffectiveFrom === 'string' ? d.earliestInlineEffectiveFrom : null,
      geofenceRadiusMeters:
        typeof d.geofenceRadiusMeters === 'number' && Number.isFinite(d.geofenceRadiusMeters)
          ? d.geofenceRadiusMeters
          : 2000,
      autoCheckout: typeof d.autoCheckout === 'boolean' ? d.autoCheckout : true,
      ...(weeklyOffDays !== undefined ? { weeklyOffDays } : {}),
      ...(holidays !== undefined ? { holidays } : {}),
      updatedAt: typeof d.updatedAt === 'string' ? d.updatedAt : undefined,
      updatedBy: typeof d.updatedBy === 'string' ? d.updatedBy : undefined,
    };
  },

  async listAttendancePolicyVersionsV21(
    companyId: string,
    dbOverride?: Firestore
  ): Promise<Array<Record<string, any>>> {
    const db = dbOverride || getFirestoreDb();
    if (!db || !companyId) return [];
    try {
      const q = query(
        collection(db, 'companies', companyId, 'settings', 'attendance_policy', 'versions'),
        orderBy('effectiveFrom', 'asc'),
        limit(50)
      );
      const snap = await getDocs(q);
      if (snap.empty) return [];
      return snap.docs
        .map((d) => d.data())
        .sort(
          (a, b) =>
            String(a.effectiveFrom || '').localeCompare(String(b.effectiveFrom || '')) ||
            Number(a.sequenceNumber || 0) - Number(b.sequenceNumber || 0) ||
            String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
        );
    } catch {
      return [];
    }
  },

  async loadMergedAttendancePolicy(
    companyId: string,
    dbOverride?: Firestore
  ): Promise<AttendanceCalendarPolicyConfig> {
    const [loaded, v21Versions] = await Promise.all([
      dbService.getAttendanceSettings(companyId, dbOverride),
      dbService.listAttendancePolicyVersionsV21(companyId, dbOverride),
    ]);

    if (v21Versions.length > 0) {
      const mapV21ToCalendarVersion = (v: Record<string, any>) => {
        const shifts = Array.isArray(v.shifts) ? v.shifts : [];
        const defShift =
          shifts.find((s: any) => s && s.shiftId === v.defaultShiftId) || shifts[0] || null;
        return {
          versionId: String(v.versionId || ''),
          effectiveFrom: String(v.effectiveFrom || '2026-01-01'),
          shiftStart: typeof defShift?.startTime === 'string' ? defShift.startTime : '09:00',
          shiftEnd: typeof defShift?.endTime === 'string' ? defShift.endTime : '17:30',
          gracePeriodMinutes:
            typeof defShift?.gracePeriodMinutes === 'number' ? defShift.gracePeriodMinutes : 10,
          absenceProcessingDelayMinutes:
            typeof v.absenceProcessingDelayMinutes === 'number' ? v.absenceProcessingDelayMinutes : 30,
          attendanceCycleStartDay:
            typeof v.attendanceCycleStartDay === 'number' ? v.attendanceCycleStartDay : 1,
          timezone: typeof v.timezone === 'string' && v.timezone.trim() ? v.timezone.trim() : 'UTC',
          weeklyOffDays: Array.isArray(v.weeklyOffDays) ? v.weeklyOffDays : [0],
          holidays: Array.isArray(v.holidays) ? v.holidays : [],
          isRetroactive: Boolean(v.isRetroactive),
          createdAt: String(v.createdAt || ''),
          createdBy: String(v.createdBy || ''),
          changeReason: typeof v.changeReason === 'string' ? v.changeReason : undefined,
        };
      };

      const mappedVersions = v21Versions.map(mapV21ToCalendarVersion);
      // Select the latest version effective on or before today in that version's timezone
      const effectiveCandidates = mappedVersions.filter((mv) => {
        const todayInVerTz = new Intl.DateTimeFormat('en-CA', {
          timeZone: mv.timezone || 'UTC',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        }).format(new Date());
        return mv.effectiveFrom <= todayInVerTz;
      });
      const activeEffective =
        effectiveCandidates.length > 0
          ? effectiveCandidates[effectiveCandidates.length - 1]
          : mappedVersions[0];

      return {
        holidays: activeEffective.holidays ?? [],
        weeklyOffDays: activeEffective.weeklyOffDays ?? [0],
        shiftStart: activeEffective.shiftStart,
        shiftEnd: activeEffective.shiftEnd,
        gracePeriodMinutes: activeEffective.gracePeriodMinutes,
        absenceProcessingDelayMinutes: activeEffective.absenceProcessingDelayMinutes ?? 30,
        attendanceGoLiveDate: loaded?.attendanceGoLiveDate ?? null,
        attendanceCycleStartDay: activeEffective.attendanceCycleStartDay ?? 1,
        timezone: activeEffective.timezone,
        policyVersions: mappedVersions,
      };
    }

    let mergedVersions = loaded?.policyVersions ?? [];
    if (loaded?.hasArchivedPolicyVersions) {
      const archived = await dbService.getArchivedAttendancePolicyVersions(companyId, dbOverride);
      if (archived.length > 0) {
        const inlineDates = new Set(mergedVersions.map((v) => v.effectiveFrom));
        mergedVersions = [
          ...archived.filter((v) => !inlineDates.has(v.effectiveFrom)),
          ...mergedVersions,
        ].sort(
          (a, b) =>
            String(a.effectiveFrom || '').localeCompare(String(b.effectiveFrom || '')) ||
            String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
        );
      }
    }
    return {
      holidays: loaded?.holidays ?? [],
      weeklyOffDays: loaded?.weeklyOffDays ?? DEFAULT_WEEKLY_OFF_DAYS,
      shiftStart: loaded?.shiftStart ?? '09:00',
      shiftEnd: loaded?.shiftEnd ?? '17:30',
      gracePeriodMinutes: loaded?.gracePeriodMinutes ?? 10,
      absenceProcessingDelayMinutes: loaded?.absenceProcessingDelayMinutes ?? 30,
      attendanceGoLiveDate: loaded?.attendanceGoLiveDate ?? null,
      attendanceCycleStartDay: loaded?.attendanceCycleStartDay ?? 1,
      timezone: loaded?.timezone ?? 'Asia/Kolkata',
      policyVersions: mergedVersions,
    };
  },

  async getEffectiveAttendancePolicyV21(
    companyId: string,
    dateStr: string,
    dbOverride?: Firestore
  ): Promise<Record<string, any> | null> {
    const db = dbOverride || getFirestoreDb();
    if (!db || !companyId) return null;
    try {
      const q = query(
        collection(db, 'companies', companyId, 'settings', 'attendance_policy', 'versions'),
        where('effectiveFrom', '<=', dateStr),
        orderBy('effectiveFrom', 'desc'),
        limit(5)
      );
      const snap = await getDocs(q);
      if (snap.empty) return null;
      const sorted = snap.docs
        .map((d) => d.data())
        .sort(
          (a, b) =>
            String(b.effectiveFrom || '').localeCompare(String(a.effectiveFrom || '')) ||
            Number(b.sequenceNumber || 0) - Number(a.sequenceNumber || 0) ||
            String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
        );
      return sorted[0] || null;
    } catch {
      return null;
    }
  },

  async getArchivedAttendancePolicyVersions(
    companyId: string,
    dbOverride?: Firestore
  ): Promise<Array<any>> {
    const db = dbOverride || getFirestoreDb();
    if (!db || !companyId) return [];
    const snap = await getDocs(
      query(
        collection(db, 'companies', companyId, 'settings'),
        where('archiveYear', '>=', ''),
        where('archiveYear', '<=', '\uf8ff')
      )
    );
    const archived: Array<any> = [];
    for (const d of snap.docs) {
      if (!d.id.startsWith('attendance_policy_archive_')) continue;
      const data = d.data();
      if (Array.isArray(data?.versions)) {
        archived.push(...data.versions);
      }
    }
    archived.sort(
      (a, b) =>
        String(a?.effectiveFrom || '').localeCompare(String(b?.effectiveFrom || '')) ||
        String(a?.createdAt || '').localeCompare(String(b?.createdAt || ''))
    );
    return archived;
  },

  async saveAttendanceSettings(
    companyId: string,
    settings: {
      shiftStart: string;
      shiftEnd: string;
      gracePeriodMinutes: number;
      absenceProcessingDelayMinutes?: number;
      attendanceGoLiveDate?: string | null;
      attendanceCycleStartDay?: number;
      timezone?: string;
      effectiveFrom?: string;
      confirmRetroactive?: boolean;
      changeReason?: string;
      geofenceRadiusMeters: number;
      autoCheckout: boolean;
      weeklyOffDays?: number[];
      holidays?: CompanyHolidayConfig[];
      updatedBy: string;
    }
  ): Promise<void> {
    if (!companyId) throw new Error('Missing company identifier.');
    await updateAttendanceSettingsApi({
      companyId,
      shiftStart: settings.shiftStart,
      shiftEnd: settings.shiftEnd,
      gracePeriodMinutes: settings.gracePeriodMinutes,
      ...(settings.absenceProcessingDelayMinutes !== undefined
        ? { absenceProcessingDelayMinutes: settings.absenceProcessingDelayMinutes }
        : {}),
      ...(settings.attendanceGoLiveDate !== undefined
        ? { attendanceGoLiveDate: settings.attendanceGoLiveDate }
        : {}),
      ...(settings.attendanceCycleStartDay !== undefined
        ? { attendanceCycleStartDay: settings.attendanceCycleStartDay }
        : {}),
      ...(settings.timezone !== undefined
        ? { timezone: settings.timezone }
        : {}),
      ...(settings.effectiveFrom !== undefined
        ? { effectiveFrom: settings.effectiveFrom }
        : {}),
      ...(settings.confirmRetroactive !== undefined
        ? { confirmRetroactive: settings.confirmRetroactive }
        : {}),
      ...(settings.changeReason !== undefined
        ? { changeReason: settings.changeReason }
        : {}),
      geofenceRadiusMeters: settings.geofenceRadiusMeters,
      autoCheckout: settings.autoCheckout,
      ...(settings.weeklyOffDays !== undefined ? { weeklyOffDays: settings.weeklyOffDays } : {}),
      ...(settings.holidays !== undefined ? { holidays: settings.holidays } : {}),
    });
  },

  async getCompOffLedger(
    scope: ScopedQueryScope,
    options?: HistoricalRangeOptions & { rollingStartDate?: string }
  ): Promise<CompOffCredit[]> {
    const db = options?.dbOverride || getFirestoreDb();
    if (!db || !scope.companyId || !scope.employeeId) return [];
    const colRef = collection(db, 'companies', scope.companyId, 'comp_off_ledger');
    const rollingStart =
      options?.rollingStartDate ||
      new Date(Date.now() - 62 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

    const [recent, available] = await Promise.all([
      fetchScopedCollection<CompOffCredit>(
        colRef,
        scope,
        [where('earnedDate', '>=', rollingStart), orderBy('earnedDate', 'desc'), orderBy(documentId(), 'asc')],
        {
          fromServer: Boolean(options?.throwOnError),
          pageSize: options?.pageSize,
          signal: options?.signal,
        }
      ),
      fetchScopedCollection<CompOffCredit>(
        colRef,
        scope,
        [where('status', '==', 'Available'), orderBy(documentId(), 'asc')],
        {
          fromServer: Boolean(options?.throwOnError),
          pageSize: options?.pageSize,
          signal: options?.signal,
        }
      ),
    ]);
    return mergeQueryBucketsById<CompOffCredit>(
      { recent, available },
      {
        companyId: scope.companyId,
        sortFn: (a, b) => String(b.earnedDate || '').localeCompare(String(a.earnedDate || '')) || String(a.id || '').localeCompare(String(b.id || '')),
      }
    );
  },

  async getCompOffLedgerHistory(
    scope: ScopedQueryScope,
    options?: HistoricalRangeOptions
  ): Promise<CompOffCredit[]> {
    const db = options?.dbOverride || getFirestoreDb();
    if (!db || !scope.companyId || !scope.employeeId) return [];
    const colRef = collection(db, 'companies', scope.companyId, 'comp_off_ledger');
    const constraints: QueryConstraint[] = [];
    if (options?.startDate) constraints.push(where('earnedDate', '>=', options.startDate));
    if (options?.endDate) constraints.push(where('earnedDate', '<=', options.endDate));
    constraints.push(orderBy('earnedDate', 'desc'), orderBy(documentId(), 'asc'));
    const list = await fetchScopedCollection<CompOffCredit>(colRef, scope, constraints, {
      fromServer: Boolean(options?.throwOnError),
      pageSize: options?.pageSize,
      signal: options?.signal,
      onStats: options?.onStats,
    });
    return mergeQueryBucketsById<CompOffCredit>(
      { hist: list },
      {
        companyId: scope.companyId,
        sortFn: (a, b) => String(b.earnedDate || '').localeCompare(String(a.earnedDate || '')) || String(a.id || '').localeCompare(String(b.id || '')),
      }
    );
  },

  async getCompOffPayouts(
    scope: ScopedQueryScope,
    options?: HistoricalRangeOptions & { maxPages?: number }
  ): Promise<CompOffPayout[]> {
    const db = options?.dbOverride || getFirestoreDb();
    if (!db || !scope.companyId || !scope.employeeId) return [];
    const colRef = collection(db, 'companies', scope.companyId, 'comp_off_payouts');
    const pageSize = options?.pageSize ?? 100;
    const constraints: QueryConstraint[] = [orderBy('monthKey', 'desc'), orderBy(documentId(), 'asc')];

    if (options?.maxPages === 1 || options?.maxPages === undefined) {
      // Operational default: latest 100 records ordered by monthKey desc, documentId asc
      const runGet = options?.throwOnError ? getDocsFromServer : getDocs;
      if (scope.role === 'admin') {
        const snap = await runGet(query(colRef, ...constraints, limit(pageSize)));
        options?.onStats?.({ pagesFetched: 1, totalDocsFetched: snap.docs.length });
        return mergeQueryBucketsById<CompOffPayout>(
          { admin: snap.docs.map((d) => ({ ...(d.data() as CompOffPayout), id: d.id })) },
          {
            companyId: scope.companyId,
            sortFn: (a, b) => String(b.monthKey || '').localeCompare(String(a.monthKey || '')) || String(a.id || '').localeCompare(String(b.id || '')),
          }
        );
      }
      if (scope.role === 'manager') {
        const [teamSnap, selfSnap] = await Promise.all([
          runGet(query(colRef, where('managerEmployeeId', '==', scope.employeeId), ...constraints, limit(pageSize))),
          runGet(query(colRef, where('employeeId', '==', scope.employeeId), ...constraints, limit(pageSize))),
        ]);
        options?.onStats?.({ pagesFetched: 2, totalDocsFetched: teamSnap.docs.length + selfSnap.docs.length });
        return mergeQueryBucketsById<CompOffPayout>(
          {
            self: selfSnap.docs.map((d) => ({ ...(d.data() as CompOffPayout), id: d.id })),
            team: teamSnap.docs.map((d) => ({ ...(d.data() as CompOffPayout), id: d.id })),
          },
          {
            companyId: scope.companyId,
            sortFn: (a, b) => String(b.monthKey || '').localeCompare(String(a.monthKey || '')) || String(a.id || '').localeCompare(String(b.id || '')),
          }
        );
      }
      const snap = await runGet(query(colRef, where('employeeId', '==', scope.employeeId), ...constraints, limit(pageSize)));
      options?.onStats?.({ pagesFetched: 1, totalDocsFetched: snap.docs.length });
      return mergeQueryBucketsById<CompOffPayout>(
        { self: snap.docs.map((d) => ({ ...(d.data() as CompOffPayout), id: d.id })) },
        {
          companyId: scope.companyId,
          sortFn: (a, b) => String(b.monthKey || '').localeCompare(String(a.monthKey || '')) || String(a.id || '').localeCompare(String(b.id || '')),
        }
      );
    }

    const list = await fetchScopedCollection<CompOffPayout>(colRef, scope, constraints, {
      fromServer: Boolean(options?.throwOnError),
      pageSize,
      signal: options?.signal,
      onStats: options?.onStats,
    });
    return mergeQueryBucketsById<CompOffPayout>(
      { hist: list },
      {
        companyId: scope.companyId,
        sortFn: (a, b) => String(b.monthKey || '').localeCompare(String(a.monthKey || '')) || String(a.id || '').localeCompare(String(b.id || '')),
      }
    );
  },

  async getCompOffPayoutsHistory(
    scope: ScopedQueryScope,
    options?: HistoricalRangeOptions
  ): Promise<CompOffPayout[]> {
    return dbService.getCompOffPayouts(scope, {
      ...options,
      pageSize: options?.pageSize ?? 100,
      maxPages: 0, // paginate all pages via fetchScopedCollection
    });
  },

  subscribeToCompOffLedger(
    scope: ScopedQueryScope,
    callback: (credits: CompOffCredit[]) => void,
    options?: OperationalSubscriptionOptions
  ): () => void {
    const db = options?.dbOverride || getFirestoreDb();
    if (!db || !scope.companyId || !scope.employeeId) return () => {};
    const colRef = collection(db, 'companies', scope.companyId, 'comp_off_ledger');
    const pageLimit = options?.pageSize ?? 100;
    const buildScoped = (prefix: string, extra: QueryConstraint[]): Array<{ key: string; q: Query }> => {
      if (scope.role === 'admin') {
        return [{ key: `${prefix}_admin`, q: query(colRef, ...extra) }];
      }
      if (scope.role === 'manager') {
        return [
          { key: `${prefix}_self`, q: query(colRef, where('employeeId', '==', scope.employeeId), ...extra) },
          { key: `${prefix}_team`, q: query(colRef, where('managerEmployeeId', '==', scope.employeeId), ...extra) },
        ];
      }
      return [{ key: `${prefix}_self`, q: query(colRef, where('employeeId', '==', scope.employeeId), ...extra) }];
    };
    const queries = [
      ...buildScoped('co_avail', [where('status', '==', 'Available')]),
      ...buildScoped('co_recent', [orderBy('earnedDate', 'desc'), limit(pageLimit)]),
    ];
    return subscribeMultiQuery<CompOffCredit>(
      queries,
      scope.companyId,
      callback,
      options?.onError,
      (a, b) => String(b.earnedDate || '').localeCompare(String(a.earnedDate || ''))
    );
  },

  subscribeToCompOffPayouts(
    scope: ScopedQueryScope,
    callback: (payouts: CompOffPayout[]) => void,
    options?: OperationalSubscriptionOptions
  ): () => void {
    const db = options?.dbOverride || getFirestoreDb();
    if (!db || !scope.companyId || !scope.employeeId) return () => {};
    const colRef = collection(db, 'companies', scope.companyId, 'comp_off_payouts');
    const pageLimit = options?.pageSize ?? 100;
    const queries: Array<{ key: string; q: Query }> =
      scope.role === 'admin'
        ? [{ key: 'cop_admin', q: query(colRef, orderBy('monthKey', 'desc'), limit(pageLimit)) }]
        : scope.role === 'manager'
          ? [
              { key: 'cop_self', q: query(colRef, where('employeeId', '==', scope.employeeId), orderBy('monthKey', 'desc'), limit(pageLimit)) },
              { key: 'cop_team', q: query(colRef, where('managerEmployeeId', '==', scope.employeeId), orderBy('monthKey', 'desc'), limit(pageLimit)) },
            ]
          : [{ key: 'cop_self', q: query(colRef, where('employeeId', '==', scope.employeeId), orderBy('monthKey', 'desc'), limit(pageLimit)) }];
    return subscribeMultiQuery<CompOffPayout>(
      queries,
      scope.companyId,
      callback,
      options?.onError,
      (a, b) => String(b.monthKey || '').localeCompare(String(a.monthKey || ''))
    );
  },
};
