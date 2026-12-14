import {
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  where,
} from 'firebase/firestore';
import { getFirestoreDb, isFirebaseConfigured } from '../lib/firebase';
import { updateAttendanceSettingsApi } from './authApi';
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

const mergeById = <T extends { id: string }>(lists: T[][]): T[] => {
  const map = new Map<string, T>();
  for (const list of lists) {
    for (const item of list) {
      map.set(item.id, item);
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
        return snap.docs.map((d) => d.data() as EmployeeDirectoryItem);
      }

      if (scope.role === 'manager') {
        const [teamSnap, selfSnap] = await Promise.all([
          getDocs(query(colRef, where('managerEmployeeId', '==', scope.employeeId))),
          getDoc(doc(colRef, scope.employeeId)),
        ]);
        const list = teamSnap.docs.map((d) => d.data() as EmployeeDirectoryItem);
        if (selfSnap.exists()) {
          list.unshift(selfSnap.data() as EmployeeDirectoryItem);
        }
        return mergeById([list]);
      }

      const selfSnap = await getDoc(doc(colRef, scope.employeeId));
      return selfSnap.exists() ? [selfSnap.data() as EmployeeDirectoryItem] : [];
    } catch (err) {
      console.warn('Scoped getEmployees notice:', err);
      return [];
    }
  },

  subscribeToEmployees(
    scope: ScopedQueryScope,
    callback: (employees: EmployeeDirectoryItem[]) => void
  ): () => void {
    const db = getFirestoreDb();
    if (!db || !scope.companyId || !scope.employeeId) return () => {};
    const colRef = collection(db, 'companies', scope.companyId, 'employees');

    if (scope.role === 'admin') {
      return onSnapshot(
        colRef,
        (snap) => callback(snap.docs.map((d) => d.data() as EmployeeDirectoryItem)),
        (err) => console.warn('Employees listener error:', err)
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
          teamList = snap.docs.map((d) => d.data() as EmployeeDirectoryItem);
          emit();
        },
        (err) => console.warn('Manager team listener error:', err)
      );
      const unsubSelf = onSnapshot(
        doc(colRef, scope.employeeId),
        (snap) => {
          selfItem = snap.exists() ? (snap.data() as EmployeeDirectoryItem) : null;
          emit();
        },
        (err) => console.warn('Manager self listener error:', err)
      );

      return () => {
        unsubTeam();
        unsubSelf();
      };
    }

    return onSnapshot(
      doc(colRef, scope.employeeId),
      (snap) => callback(snap.exists() ? [snap.data() as EmployeeDirectoryItem] : []),
      (err) => console.warn('Self employee listener error:', err)
    );
  },

  async getAttendanceRecords(scope: ScopedQueryScope): Promise<DailyAttendanceRecord[]> {
    const db = getFirestoreDb();
    if (!db || !scope.companyId || !scope.employeeId) return [];
    try {
      const colRef = collection(db, 'companies', scope.companyId, 'attendance');
      if (scope.role === 'admin') {
        const snap = await getDocs(colRef);
        return snap.docs.map((d) => d.data() as DailyAttendanceRecord);
      }
      if (scope.role === 'manager') {
        const [teamSnap, selfSnap] = await Promise.all([
          getDocs(query(colRef, where('managerEmployeeId', '==', scope.employeeId))),
          getDocs(query(colRef, where('employeeId', '==', scope.employeeId))),
        ]);
        return mergeById([
          selfSnap.docs.map((d) => d.data() as DailyAttendanceRecord),
          teamSnap.docs.map((d) => d.data() as DailyAttendanceRecord),
        ]);
      }
      const snap = await getDocs(query(colRef, where('employeeId', '==', scope.employeeId)));
      return snap.docs.map((d) => d.data() as DailyAttendanceRecord);
    } catch (err) {
      console.warn('Scoped getAttendanceRecords notice:', err);
      return [];
    }
  },

  subscribeToAttendance(
    scope: ScopedQueryScope,
    callback: (records: DailyAttendanceRecord[]) => void
  ): () => void {
    const db = getFirestoreDb();
    if (!db || !scope.companyId || !scope.employeeId) return () => {};
    const colRef = collection(db, 'companies', scope.companyId, 'attendance');

    if (scope.role === 'admin') {
      return onSnapshot(
        colRef,
        (snap) => callback(snap.docs.map((d) => d.data() as DailyAttendanceRecord)),
        (err) => console.warn('Attendance listener error:', err)
      );
    }
    if (scope.role === 'manager') {
      let selfDocs: DailyAttendanceRecord[] = [];
      let teamDocs: DailyAttendanceRecord[] = [];
      const emit = () => callback(mergeById([selfDocs, teamDocs]));
      const u1 = onSnapshot(
        query(colRef, where('employeeId', '==', scope.employeeId)),
        (snap) => {
          selfDocs = snap.docs.map((d) => d.data() as DailyAttendanceRecord);
          emit();
        },
        (err) => console.warn('Self attendance listener error:', err)
      );
      const u2 = onSnapshot(
        query(colRef, where('managerEmployeeId', '==', scope.employeeId)),
        (snap) => {
          teamDocs = snap.docs.map((d) => d.data() as DailyAttendanceRecord);
          emit();
        },
        (err) => console.warn('Team attendance listener error:', err)
      );
      return () => {
        u1();
        u2();
      };
    }

    return onSnapshot(
      query(colRef, where('employeeId', '==', scope.employeeId)),
      (snap) => callback(snap.docs.map((d) => d.data() as DailyAttendanceRecord)),
      (err) => console.warn('Attendance listener error:', err)
    );
  },

  async getLeaveRequests(scope: ScopedQueryScope): Promise<LeaveRequest[]> {
    const db = getFirestoreDb();
    if (!db || !scope.companyId || !scope.employeeId) return [];
    try {
      const colRef = collection(db, 'companies', scope.companyId, 'leave_requests');
      if (scope.role === 'admin') {
        const snap = await getDocs(colRef);
        return snap.docs.map((d) => d.data() as LeaveRequest);
      }
      if (scope.role === 'manager') {
        const [teamSnap, selfSnap] = await Promise.all([
          getDocs(query(colRef, where('managerEmployeeId', '==', scope.employeeId))),
          getDocs(query(colRef, where('employeeId', '==', scope.employeeId))),
        ]);
        return mergeById([
          selfSnap.docs.map((d) => d.data() as LeaveRequest),
          teamSnap.docs.map((d) => d.data() as LeaveRequest),
        ]);
      }
      const snap = await getDocs(query(colRef, where('employeeId', '==', scope.employeeId)));
      return snap.docs.map((d) => d.data() as LeaveRequest);
    } catch (err) {
      console.warn('Scoped getLeaveRequests notice:', err);
      return [];
    }
  },

  subscribeToLeaveRequests(
    scope: ScopedQueryScope,
    callback: (leaves: LeaveRequest[]) => void
  ): () => void {
    const db = getFirestoreDb();
    if (!db || !scope.companyId || !scope.employeeId) return () => {};
    const colRef = collection(db, 'companies', scope.companyId, 'leave_requests');

    if (scope.role === 'admin') {
      return onSnapshot(
        colRef,
        (snap) => callback(snap.docs.map((d) => d.data() as LeaveRequest)),
        (err) => console.warn('Leaves listener error:', err)
      );
    }
    if (scope.role === 'manager') {
      let selfDocs: LeaveRequest[] = [];
      let teamDocs: LeaveRequest[] = [];
      const emit = () => callback(mergeById([selfDocs, teamDocs]));
      const u1 = onSnapshot(
        query(colRef, where('employeeId', '==', scope.employeeId)),
        (snap) => {
          selfDocs = snap.docs.map((d) => d.data() as LeaveRequest);
          emit();
        },
        (err) => console.warn('Self leaves listener error:', err)
      );
      const u2 = onSnapshot(
        query(colRef, where('managerEmployeeId', '==', scope.employeeId)),
        (snap) => {
          teamDocs = snap.docs.map((d) => d.data() as LeaveRequest);
          emit();
        },
        (err) => console.warn('Team leaves listener error:', err)
      );
      return () => {
        u1();
        u2();
      };
    }

    return onSnapshot(
      query(colRef, where('employeeId', '==', scope.employeeId)),
      (snap) => callback(snap.docs.map((d) => d.data() as LeaveRequest)),
      (err) => console.warn('Leaves listener error:', err)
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

  async getRegularizationRequests(scope: ScopedQueryScope): Promise<RegularizationRequest[]> {
    const db = getFirestoreDb();
    if (!db || !scope.companyId || !scope.employeeId) return [];
    try {
      const colRef = collection(db, 'companies', scope.companyId, 'regularization_requests');
      if (scope.role === 'admin') {
        const snap = await getDocs(colRef);
        return snap.docs.map((d) => d.data() as RegularizationRequest);
      }
      if (scope.role === 'manager') {
        const [teamSnap, selfSnap] = await Promise.all([
          getDocs(query(colRef, where('managerEmployeeId', '==', scope.employeeId))),
          getDocs(query(colRef, where('employeeId', '==', scope.employeeId))),
        ]);
        return mergeById([
          selfSnap.docs.map((d) => d.data() as RegularizationRequest),
          teamSnap.docs.map((d) => d.data() as RegularizationRequest),
        ]);
      }
      const snap = await getDocs(query(colRef, where('employeeId', '==', scope.employeeId)));
      return snap.docs.map((d) => d.data() as RegularizationRequest);
    } catch (err) {
      console.warn('Scoped getRegularizationRequests notice:', err);
      return [];
    }
  },

  subscribeToRegularizations(
    scope: ScopedQueryScope,
    callback: (regs: RegularizationRequest[]) => void
  ): () => void {
    const db = getFirestoreDb();
    if (!db || !scope.companyId || !scope.employeeId) return () => {};
    const colRef = collection(db, 'companies', scope.companyId, 'regularization_requests');

    if (scope.role === 'admin') {
      return onSnapshot(
        colRef,
        (snap) => callback(snap.docs.map((d) => d.data() as RegularizationRequest)),
        (err) => console.warn('Regularizations listener error:', err)
      );
    }
    if (scope.role === 'manager') {
      let selfDocs: RegularizationRequest[] = [];
      let teamDocs: RegularizationRequest[] = [];
      const emit = () => callback(mergeById([selfDocs, teamDocs]));
      const u1 = onSnapshot(
        query(colRef, where('employeeId', '==', scope.employeeId)),
        (snap) => {
          selfDocs = snap.docs.map((d) => d.data() as RegularizationRequest);
          emit();
        },
        (err) => console.warn('Self reg listener error:', err)
      );
      const u2 = onSnapshot(
        query(colRef, where('managerEmployeeId', '==', scope.employeeId)),
        (snap) => {
          teamDocs = snap.docs.map((d) => d.data() as RegularizationRequest);
          emit();
        },
        (err) => console.warn('Team reg listener error:', err)
      );
      return () => {
        u1();
        u2();
      };
    }

    return onSnapshot(
      query(colRef, where('employeeId', '==', scope.employeeId)),
      (snap) => callback(snap.docs.map((d) => d.data() as RegularizationRequest)),
      (err) => console.warn('Regularizations listener error:', err)
    );
  },

  async getAttendanceSettings(companyId: string): Promise<{
    shiftStart: string;
    shiftEnd: string;
    gracePeriodMinutes: number;
    geofenceRadiusMeters: number;
    autoCheckout: boolean;
    weeklyOffDays?: number[];
    holidays?: CompanyHolidayConfig[];
    updatedAt?: string;
    updatedBy?: string;
  } | null> {
    const db = getFirestoreDb();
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

  async saveAttendanceSettings(
    companyId: string,
    settings: {
      shiftStart: string;
      shiftEnd: string;
      gracePeriodMinutes: number;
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
      geofenceRadiusMeters: settings.geofenceRadiusMeters,
      autoCheckout: settings.autoCheckout,
      ...(settings.weeklyOffDays !== undefined ? { weeklyOffDays: settings.weeklyOffDays } : {}),
      ...(settings.holidays !== undefined ? { holidays: settings.holidays } : {}),
    });
  },

  subscribeToCompOffLedger(
    scope: ScopedQueryScope,
    callback: (credits: CompOffCredit[]) => void
  ): () => void {
    const db = getFirestoreDb();
    if (!db || !scope.companyId || !scope.employeeId) return () => {};
    const colRef = collection(db, 'companies', scope.companyId, 'comp_off_ledger');
    if (scope.role === 'admin') {
      return onSnapshot(colRef, (snap) => callback(snap.docs.map((d) => d.data() as CompOffCredit)), (err) => console.warn('CompOff ledger error:', err));
    }
    if (scope.role === 'manager') {
      let selfDocs: CompOffCredit[] = [];
      let teamDocs: CompOffCredit[] = [];
      const emit = () => callback(mergeById([selfDocs, teamDocs]));
      const u1 = onSnapshot(query(colRef, where('employeeId', '==', scope.employeeId)), (snap) => { selfDocs = snap.docs.map((d) => d.data() as CompOffCredit); emit(); });
      const u2 = onSnapshot(query(colRef, where('managerEmployeeId', '==', scope.employeeId)), (snap) => { teamDocs = snap.docs.map((d) => d.data() as CompOffCredit); emit(); });
      return () => { u1(); u2(); };
    }
    return onSnapshot(query(colRef, where('employeeId', '==', scope.employeeId)), (snap) => callback(snap.docs.map((d) => d.data() as CompOffCredit)), (err) => console.warn('CompOff ledger error:', err));
  },

  subscribeToCompOffPayouts(
    scope: ScopedQueryScope,
    callback: (payouts: CompOffPayout[]) => void
  ): () => void {
    const db = getFirestoreDb();
    if (!db || !scope.companyId || !scope.employeeId) return () => {};
    const colRef = collection(db, 'companies', scope.companyId, 'comp_off_payouts');
    if (scope.role === 'admin') {
      return onSnapshot(colRef, (snap) => callback(snap.docs.map((d) => d.data() as CompOffPayout)), (err) => console.warn('CompOff payouts error:', err));
    }
    if (scope.role === 'manager') {
      let selfDocs: CompOffPayout[] = [];
      let teamDocs: CompOffPayout[] = [];
      const emit = () => callback(mergeById([selfDocs, teamDocs]));
      const u1 = onSnapshot(query(colRef, where('employeeId', '==', scope.employeeId)), (snap) => { selfDocs = snap.docs.map((d) => d.data() as CompOffPayout); emit(); });
      const u2 = onSnapshot(query(colRef, where('managerEmployeeId', '==', scope.employeeId)), (snap) => { teamDocs = snap.docs.map((d) => d.data() as CompOffPayout); emit(); });
      return () => { u1(); u2(); };
    }
    return onSnapshot(query(colRef, where('employeeId', '==', scope.employeeId)), (snap) => callback(snap.docs.map((d) => d.data() as CompOffPayout)), (err) => console.warn('CompOff payouts error:', err));
  },
};
