import React, { createContext, useContext, useState, useEffect, useCallback, useRef, useMemo } from 'react';
import {
  createPunchAttemptCoordinator,
  type PunchAttemptCoordinator,
} from '../utils/punchReliability';
import {
  DailyAttendanceRecord,
  AttendanceStatus,
  WorkingTimelineItem,
  LeaveBalance,
  LeaveLedgerEntry,
  LeavePolicyConfig,
  LeaveRequest,
  TaskItem,
  NotificationItem,
  EmployeeDirectoryItem,
  RegularizationRequest,
  CheckInLocation,
  EmployeeLeaveBalanceBreakdown,
  CompOffCredit,
  CompOffPayout,
  OvertimeRequestDoc,
  AttendanceBreakEvent,
  AttendancePolicyVersionConfig,
  AttendanceShiftDefinition,
  EmployeeShiftAssignmentDoc,
} from '../types';
import {
  initialLeaveBalances,
  initialTasks,
} from '../data/mockData';
import { isValidGpsCoordinates, previewTenantGeofence } from '../utils/geofence';
import { useAuth } from './AuthContext';
import { dbService } from '../services/dbService';
import {
  adminEmployeesApi,
  approvalActionApi,
  cancelLeaveRequestApi,
  requestLeaveCancellationApi,
  reviewLeaveCancellationApi,
  compOffActionApi,
  listShiftAssignmentsApi,
  punchAttendanceApi,
  reviewOvertimeApi,
  submitLeaveRequestApi,
  submitOvertimeApi,
  submitRegularizationApi,
} from '../services/authApi';
import {
  AttendanceCalendarPolicyConfig,
} from '../utils/monthlyAttendanceReport';
import {
  DEFAULT_WEEKLY_OFF_DAYS,
  getCompanyDateString,
  getCompanyNowParts,
  getIstNowParts,
  normalizeToIsoDateString,
} from '../utils/dateUtils';
import { getRollingStartDate } from '../utils/queryHelpers';
import {
  formatLateCutoffLabel,
  formatMinutesTo12hClock,
  parseHhMmToMinutes,
  resolveDailyAttendanceStatus,
  ResolvedDailyStatusResult,
} from '../utils/attendanceStatusEngine';
import {
  resolveEmployeeApplicableShifts,
  resolveShiftSelectionRequirement,
} from '../utils/attendanceShiftHelpers';

export const getIstDateString = (d: Date = new Date()): string => {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
};

interface AttendanceContextType {
  isCheckedIn: boolean;
  isCheckedOut: boolean;
  checkInTime: string | null;
  checkOutTime: string | null;
  checkInLocation: CheckInLocation | null;
  checkOutLocation: CheckInLocation | null;
  isTrackingLocation: boolean;
  locationError: string | null;
  workingDuration: string;
  workingDurationSeconds: number;
  todayStatus: 'Not Checked In' | 'Present' | 'Day Completed';

  checkIn: (manualLocation?: Partial<CheckInLocation>, shiftIdOverride?: string) => Promise<CheckInLocation>;
  refreshLocation: () => Promise<CheckInLocation>;
  checkOut: (manualLocation?: Partial<CheckInLocation>, shiftIdOverride?: string) => Promise<CheckInLocation>;
  resetDay: () => void;

  timelineItems: WorkingTimelineItem[];
  addTimelineNote: (title: string, description: string) => void;

  attendanceHistory: DailyAttendanceRecord[];

  leaveBalances: LeaveBalance[];
  leaveLedger: LeaveLedgerEntry[];
  effectiveLeavePolicy: LeavePolicyConfig | null;
  leaveRequests: LeaveRequest[];
  getEmployeeLeaveBalances: (employeeId?: string) => EmployeeLeaveBalanceBreakdown;
  applyLeave: (request: Omit<LeaveRequest, 'id' | 'status' | 'appliedDate'>) => Promise<void>;
  cancelLeaveRequest: (id: string) => Promise<void>;
  requestLeaveCancellation: (payload: {
    requestId: string;
    mode?: 'full' | 'half_day' | 'partial';
    selectedDates?: string[];
    cancelDays?: number;
    reason: string;
  }) => Promise<void>;
  reviewLeaveCancellation: (
    requestId: string,
    decision: 'Approved' | 'Rejected',
    remarks?: string
  ) => Promise<void>;
  approveLeave: (id: string, adminRemarks?: string, reviewerName?: string) => Promise<void>;
  rejectLeave: (id: string, adminRemarks?: string, reviewerName?: string) => Promise<void>;

  regularizationRequests: RegularizationRequest[];
  pendingRegularizationCount: number;
  applyRegularization: (
    req: Omit<RegularizationRequest, 'id' | 'status' | 'appliedDate' | 'reviewedBy' | 'reviewedAt' | 'adminRemarks'>
  ) => Promise<void>;
  approveRegularization: (id: string, adminRemarks?: string, reviewerName?: string) => Promise<void>;
  rejectRegularization: (id: string, adminRemarks?: string, reviewerName?: string) => Promise<void>;

  compOffCredits: CompOffCredit[];
  compOffPayouts: CompOffPayout[];
  overtimeRequests: OvertimeRequestDoc[];
  activeV21Policy: AttendancePolicyVersionConfig | null;
  activeV21Shifts: AttendanceShiftDefinition[];
  assignedShifts: EmployeeShiftAssignmentDoc[];
  applicableShifts: AttendanceShiftDefinition[];
  hasNoValidShiftAssignment: boolean;
  requiresExplicitShiftSelection: boolean;
  selectedShiftId: string | null;
  setSelectedShiftId: (shiftId: string | null) => void;
  todayShiftRecords: DailyAttendanceRecord[];
  selectedShiftRecord: DailyAttendanceRecord | null;
  shiftAssignmentsError: string | null;
  activeBreakId: string | null;
  todayBreaks: AttendanceBreakEvent[];
  totalBreakMinutes: number;
  isBreakLoading: boolean;
  startBreak: (options?: { shiftId?: string; location?: CheckInLocation | null }) => Promise<void>;
  endBreak: (options?: { shiftId?: string; location?: CheckInLocation | null }) => Promise<void>;
  submitOvertime: (payload: { date: string; shiftId?: string; reason: string }) => Promise<OvertimeRequestDoc>;
  reviewOvertime: (requestId: string, decision: 'Approved' | 'Rejected', remarks?: string) => Promise<void>;
  isLoadingCompOffHistory: boolean;
  compOffHistoryError: string | null;
  hasLoadedFullCompOffHistory: boolean;
  loadHistoricalCompOffData: () => Promise<void>;
  awardSundayCompOff: (employeeId: string, date: string) => Promise<CompOffCredit>;
  rejectSundayCompOff: (employeeId: string, date: string, rejectionReason: string) => Promise<CompOffCredit>;
  generateCompOffPayout: (employeeId: string, monthKey: string, remarks?: string) => Promise<CompOffPayout>;
  attendanceCalendarPolicy: AttendanceCalendarPolicyConfig;
  isPolicyReady: boolean;
  policyLoadError: string | null;
  retryAttendancePolicyLoad: () => Promise<void>;
  refreshAttendanceSettings: () => Promise<void>;
  getEmployeeTodayStatus: (employee: EmployeeDirectoryItem) => ResolvedDailyStatusResult;

  tasks: TaskItem[];
  toggleTaskStatus: (id: string) => void;
  addTask: (task: Omit<TaskItem, 'id'>) => void;

  notifications: NotificationItem[];
  unreadNotificationCount: number;
  markNotificationAsRead: (id: string) => void;
  markAllNotificationsAsRead: () => void;
  addNotification: (title: string, message: string, type?: NotificationItem['type']) => void;

  employees: EmployeeDirectoryItem[];
  addEmployee: (emp: any) => Promise<{ employee: EmployeeDirectoryItem; tempPassword: string }>;
  updateEmployee: (idOrEmpId: string, updates: any) => Promise<void>;
  deleteEmployee: (
    idOrEmpId: string,
    options?: { relievingDate?: string; relieveReason?: string; relieveNotes?: string }
  ) => Promise<void>;
  toggleEmployeeStatus: (idOrEmpId: string) => Promise<void>;
  toggleEmployeeGeofence: (idOrEmpId: string) => Promise<void>;
  resetEmployeePassword: (empId: string) => Promise<{
    tempPassword: string;
    claimsSyncPending?: boolean;
    warning?: string;
  }>;
  importEmployees: (rows: any[]) => Promise<{
    created: Array<{ employeeId: string; fullName: string; tempPassword: string }>;
    errors: Array<{ employeeId: string; reason: string }>;
  }>;
  clearAllData: () => void;
}

const AttendanceContext = createContext<AttendanceContextType | undefined>(undefined);

const ZERO_BALANCES: EmployeeLeaveBalanceBreakdown = {
  casualLeave: { available: 0, total: 0, used: 0 },
  sickLeave: { available: 0, total: 0, used: 0 },
  earnedLeave: { available: 0, total: 0, used: 0 },
  permissionsRemaining: 2,
  permissionsTotal: 2,
};

const LEGACY_DEFAULT_BALANCES: EmployeeLeaveBalanceBreakdown = {
  casualLeave: { available: 12, total: 12, used: 0 },
  sickLeave: { available: 8, total: 8, used: 0 },
  earnedLeave: { available: 18, total: 18, used: 0 },
  permissionsRemaining: 2,
  permissionsTotal: 2,
};

export const AttendanceProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user, role, companyId, isAuthenticated } = useAuth();

  const [isCheckedIn, setIsCheckedIn] = useState<boolean>(false);
  const [isCheckedOut, setIsCheckedOut] = useState<boolean>(false);
  const [checkInTime, setCheckInTime] = useState<string | null>(null);
  const [checkOutTime, setCheckOutTime] = useState<string | null>(null);
  const [workingDurationSeconds, setWorkingDurationSeconds] = useState<number>(0);

  const [checkInLocation, setCheckInLocation] = useState<CheckInLocation | null>(null);
  const [checkOutLocation, setCheckOutLocation] = useState<CheckInLocation | null>(null);
  const [isTrackingLocation, setIsTrackingLocation] = useState<boolean>(false);
  const [locationError, setLocationError] = useState<string | null>(null);

  const [timelineItems, setTimelineItems] = useState<WorkingTimelineItem[]>([]);
  const [attendanceHistory, setAttendanceHistory] = useState<DailyAttendanceRecord[]>([]);
  const [leaveRequests, setLeaveRequests] = useState<LeaveRequest[]>([]);
  const [employeeBalancesMap, setEmployeeBalancesMap] = useState<
    Record<string, EmployeeLeaveBalanceBreakdown>
  >({});
  const [effectiveLeavePolicy, setEffectiveLeavePolicy] = useState<LeavePolicyConfig | null>(null);
  const [leaveLedger, setLeaveLedger] = useState<LeaveLedgerEntry[]>([]);
  const [regularizationRequests, setRegularizationRequests] = useState<RegularizationRequest[]>([]);
  const [overtimeRequests, setOvertimeRequests] = useState<OvertimeRequestDoc[]>([]);
  const [activeV21Policy, setActiveV21Policy] = useState<AttendancePolicyVersionConfig | null>(null);
  const [activeV21Shifts, setActiveV21Shifts] = useState<AttendanceShiftDefinition[]>([]);
  const [assignedShifts, setAssignedShifts] = useState<EmployeeShiftAssignmentDoc[]>([]);
  const [selectedShiftId, setSelectedShiftId] = useState<string | null>(null);
  useEffect(() => {
    setLocationError(null);
  }, [selectedShiftId]);
  const [shiftAssignmentsLoaded, setShiftAssignmentsLoaded] = useState(false);
  const [shiftAssignmentsError, setShiftAssignmentsError] = useState<string | null>(null);
  const [isBreakLoading, setIsBreakLoading] = useState(false);
  const breakActionInFlightRef = useRef(false);
  const [compOffCredits, setCompOffCredits] = useState<CompOffCredit[]>([]);
  const [compOffPayouts, setCompOffPayouts] = useState<CompOffPayout[]>([]);
  const [attendanceCalendarPolicy, setAttendanceCalendarPolicy] =
    useState<AttendanceCalendarPolicyConfig>({
      holidays: [],
      weeklyOffDays: DEFAULT_WEEKLY_OFF_DAYS,
      shiftStart: '09:00',
      shiftEnd: '17:30',
      gracePeriodMinutes: 10,
      absenceProcessingDelayMinutes: 30,
      attendanceGoLiveDate: null,
      attendanceCycleStartDay: 1,
      timezone: 'Asia/Kolkata',
      policyVersions: [],
    });
  const [tasks, setTasks] = useState<TaskItem[]>(initialTasks);
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [employees, setEmployees] = useState<EmployeeDirectoryItem[]>([]);
  const [isPolicyReady, setIsPolicyReady] = useState(false);
  const [policyLoadError, setPolicyLoadError] = useState<string | null>(null);
  const [isLoadingCompOffHistory, setIsLoadingCompOffHistory] = useState(false);
  const [compOffHistoryError, setCompOffHistoryError] = useState<string | null>(null);
  const [hasLoadedFullCompOffHistory, setHasLoadedFullCompOffHistory] = useState(false);
  const hasLoadedFullCompOffHistoryRef = useRef(false);
  const policyLoadSeqRef = useRef(0);
  const compOffSeqRef = useRef(0);
  const compOffHistoryAbortRef = useRef<AbortController | null>(null);
  const punchCoordinatorRef = useRef<PunchAttemptCoordinator | null>(null);
  if (!punchCoordinatorRef.current) {
    punchCoordinatorRef.current = createPunchAttemptCoordinator();
  }

  const addNotification = useCallback(
    (title: string, message: string, type: NotificationItem['type'] = 'system') => {
      const newNotif: NotificationItem = {
        id: `NOTIF-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        title,
        message,
        time: 'Just now',
        type,
        read: false,
      };
      setNotifications((prev) => [newNotif, ...prev]);
    },
    []
  );

  const refreshAttendanceSettings = useCallback(async () => {
    if (!companyId) return;
    const seq = ++policyLoadSeqRef.current;
    setPolicyLoadError(null);
    try {
      const mergedPolicy = await dbService.loadMergedAttendancePolicy(companyId);
      const companyToday = getCompanyDateString(mergedPolicy?.timezone);
      const [v21Policy, leavePolicy] = await Promise.all([
        dbService.getEffectiveAttendancePolicyV21(companyId, companyToday),
        dbService.getEffectiveLeavePolicy(companyId, companyToday),
      ]);
      if (seq === policyLoadSeqRef.current) {
        setAttendanceCalendarPolicy(mergedPolicy);
        setActiveV21Policy((v21Policy as AttendancePolicyVersionConfig | null) || null);
        setActiveV21Shifts(Array.isArray(v21Policy?.shifts) ? v21Policy!.shifts : []);
        setEffectiveLeavePolicy(leavePolicy);
        setIsPolicyReady(true);
        setPolicyLoadError(null);
      }
    } catch (err: any) {
      console.warn('Attendance settings policy load notice:', err);
      if (seq === policyLoadSeqRef.current) {
        setPolicyLoadError(
          err?.message || 'Unable to load company attendance policy. Please retry.'
        );
      }
    }
  }, [companyId]);

  const retryAttendancePolicyLoad = useCallback(async () => {
    await refreshAttendanceSettings();
  }, [refreshAttendanceSettings]);

  const refreshCompOffData = useCallback(
    async (signal?: AbortSignal) => {
      if (!isAuthenticated || !companyId || !user?.employeeId) return;
      const seq = ++compOffSeqRef.current;
      const scope = { companyId, role, employeeId: user.employeeId };
      const rollingStartDate = getRollingStartDate(attendanceCalendarPolicy.timezone, 62);
      try {
        const [credits, payouts] = hasLoadedFullCompOffHistoryRef.current
          ? await Promise.all([
            dbService.getCompOffLedgerHistory(scope, { throwOnError: true, signal }),
            dbService.getCompOffPayoutsHistory(scope, { throwOnError: true, signal }),
          ])
          : await Promise.all([
            dbService.getCompOffLedger(scope, { rollingStartDate, signal }),
            dbService.getCompOffPayouts(scope, { pageSize: 100, signal }),
          ]);
        if (!signal?.aborted && seq === compOffSeqRef.current) {
          setCompOffCredits(credits);
          setCompOffPayouts(payouts);
        }
      } catch (err: any) {
        if (err?.name !== 'AbortError') {
          console.warn('Comp Off sync warning:', err);
        }
      }
    },
    [isAuthenticated, companyId, role, user?.employeeId, attendanceCalendarPolicy.timezone]
  );

  const loadHistoricalCompOffData = useCallback(async () => {
    if (!isAuthenticated || !companyId || !user?.employeeId) return;
    compOffHistoryAbortRef.current?.abort();
    const controller = new AbortController();
    compOffHistoryAbortRef.current = controller;
    const seq = ++compOffSeqRef.current;
    const scope = { companyId, role, employeeId: user.employeeId };
    setIsLoadingCompOffHistory(true);
    setCompOffHistoryError(null);
    try {
      const [allCredits, allPayouts] = await Promise.all([
        dbService.getCompOffLedgerHistory(scope, { throwOnError: true, signal: controller.signal }),
        dbService.getCompOffPayoutsHistory(scope, { throwOnError: true, signal: controller.signal }),
      ]);
      if (!controller.signal.aborted && seq === compOffSeqRef.current) {
        setCompOffCredits(allCredits);
        setCompOffPayouts(allPayouts);
        hasLoadedFullCompOffHistoryRef.current = true;
        setHasLoadedFullCompOffHistory(true);
        setIsLoadingCompOffHistory(false);
        setCompOffHistoryError(null);
      }
    } catch (err: any) {
      if (controller.signal.aborted || err?.name === 'AbortError' || seq !== compOffSeqRef.current) return;
      setIsLoadingCompOffHistory(false);
      setCompOffHistoryError(err?.message || 'Unable to load full Comp Off history. Please retry.');
    }
  }, [isAuthenticated, companyId, role, user?.employeeId]);

  // Clear state cleanly when logged out, hydrate ONLY scoped data when authenticated
  useEffect(() => {
    if (!isAuthenticated || !companyId || !user?.employeeId) {
      policyLoadSeqRef.current += 1;
      compOffSeqRef.current += 1;
      compOffHistoryAbortRef.current?.abort();
      setIsPolicyReady(false);
      setPolicyLoadError(null);
      setIsLoadingCompOffHistory(false);
      setCompOffHistoryError(null);
      setHasLoadedFullCompOffHistory(false);
      setEmployees([]);
      setAttendanceHistory([]);
      setLeaveRequests([]);
      setRegularizationRequests([]);
      setCompOffCredits([]);
      setCompOffPayouts([]);
      setAttendanceCalendarPolicy({
        holidays: [],
        weeklyOffDays: DEFAULT_WEEKLY_OFF_DAYS,
        shiftStart: '09:00',
        shiftEnd: '17:30',
        gracePeriodMinutes: 10,
        absenceProcessingDelayMinutes: 30,
        attendanceGoLiveDate: null,
        attendanceCycleStartDay: 1,
        timezone: 'Asia/Kolkata',
        policyVersions: [],
      });
      setEmployeeBalancesMap({});
      setEffectiveLeavePolicy(null);
      setActiveV21Policy(null);
      setActiveV21Shifts([]);
      setAssignedShifts([]);
      setSelectedShiftId(null);
      setLeaveLedger([]);
      setIsCheckedIn(false);
      setIsCheckedOut(false);
      setCheckInTime(null);
      setCheckOutTime(null);
      setCheckInLocation(null);
      setCheckOutLocation(null);
      setWorkingDurationSeconds(0);
      setTimelineItems([]);
      return;
    }

    const scope = { companyId, role, employeeId: user.employeeId };
    let cancelled = false;

    const loadInitial = async () => {
      const seq = ++policyLoadSeqRef.current;
      setIsPolicyReady(false);
      setPolicyLoadError(null);
      try {
        const mergedPolicy = await dbService.loadMergedAttendancePolicy(companyId);
        const companyToday = getCompanyDateString(mergedPolicy?.timezone);
        const [v21Policy, leavePolicy] = await Promise.all([
          dbService.getEffectiveAttendancePolicyV21(companyId, companyToday),
          dbService.getEffectiveLeavePolicy(companyId, companyToday),
        ]);
        if (!cancelled && seq === policyLoadSeqRef.current) {
          setAttendanceCalendarPolicy(mergedPolicy);
          setActiveV21Policy((v21Policy as AttendancePolicyVersionConfig | null) || null);
          setActiveV21Shifts(Array.isArray(v21Policy?.shifts) ? v21Policy!.shifts : []);
          setEffectiveLeavePolicy(leavePolicy);
          setIsPolicyReady(true);
          setPolicyLoadError(null);
        }
      } catch (policyErr: any) {
        if (!cancelled && seq === policyLoadSeqRef.current) {
          setIsPolicyReady(false);
          setPolicyLoadError(
            policyErr?.message ||
            'Unable to load company attendance policy. Please retry before marking or reviewing attendance.'
          );
        }
      }
    };

    void loadInitial();

    const unsubEmps = dbService.subscribeToEmployees(
      scope,
      (emps) => {
        if (!cancelled) setEmployees(emps);
      },
      {
        onError: (err) => console.warn('Employees listener error:', err),
      }
    );

    return () => {
      cancelled = true;
      unsubEmps();
    };
  }, [isAuthenticated, companyId, role, user?.employeeId]);

  // Attach bounded operational listeners ONLY after company policy (timezone) is ready
  useEffect(() => {
    if (!isAuthenticated || !companyId || !user?.employeeId || !isPolicyReady) {
      return;
    }

    const scope = { companyId, role, employeeId: user.employeeId };
    const rollingStartDate = getRollingStartDate(attendanceCalendarPolicy.timezone, 62);
    let cancelled = false;
    const compOffController = new AbortController();
    void refreshCompOffData(compOffController.signal);

    const handleListenerError = (label: string) => (err: Error) => {
      if (!cancelled) {
        console.warn(`${label}:`, err);
      }
    };

    const todayOnlyDate =
      role === 'admin' ? getRollingStartDate(attendanceCalendarPolicy.timezone, 0) : undefined;
    const unsubAtt = dbService.subscribeToAttendance(
      scope,
      (records) => {
        if (!cancelled) setAttendanceHistory(records);
      },
      {
        rollingStartDate,
        todayOnlyDate,
        onError: handleListenerError('Attendance listener error'),
      }
    );
    const unsubLeaves = dbService.subscribeToLeaveRequests(
      scope,
      (leaves) => {
        if (!cancelled) setLeaveRequests(leaves);
      },
      { rollingStartDate, onError: handleListenerError('Leave requests listener error') }
    );
    const unsubRegs = dbService.subscribeToRegularizations(
      scope,
      (regs) => {
        if (!cancelled) setRegularizationRequests(regs);
      },
      { rollingStartDate, onError: handleListenerError('Regularizations listener error') }
    );

    return () => {
      cancelled = true;
      compOffController.abort();
      unsubAtt();
      unsubLeaves();
      unsubRegs();
    };
  }, [isAuthenticated, companyId, role, user?.employeeId, isPolicyReady, attendanceCalendarPolicy.timezone, refreshCompOffData]);

  const todayCompanyDate = getCompanyDateString(attendanceCalendarPolicy?.timezone);

  // Load current user's shift assignments when authenticated as employee or manager
  useEffect(() => {
    if (!isAuthenticated || !companyId || !user?.employeeId || (role !== 'employee' && role !== 'manager')) {
      setAssignedShifts([]);
      setShiftAssignmentsError(null);
      setShiftAssignmentsLoaded(true);
      return;
    }
    let cancelled = false;
    setShiftAssignmentsLoaded(false);
    listShiftAssignmentsApi(user.employeeId)
      .then((res) => {
        if (!cancelled) {
          setAssignedShifts(Array.isArray(res?.assignments) ? res.assignments : []);
          setShiftAssignmentsError(null);
        }
      })
      .catch((err: any) => {
        if (!cancelled) {
          setAssignedShifts([]);
          setShiftAssignmentsError(err?.message || 'Unable to load shift assignments.');
        }
      })
      .finally(() => {
        if (!cancelled) setShiftAssignmentsLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [isAuthenticated, companyId, role, user?.employeeId]);

  const {
    shifts: applicableShifts,
    hasNoValidAssignment: hasNoValidShiftAssignment,
  } = useMemo(
    () =>
      resolveEmployeeApplicableShifts({
        assignments: assignedShifts,
        policyShifts: activeV21Shifts,
        defaultShiftId: activeV21Policy?.defaultShiftId,
        allowMultipleShiftsPerDay: activeV21Policy?.allowMultipleShiftsPerDay,
        todayIso: todayCompanyDate,
      }),
    [
      assignedShifts,
      activeV21Shifts,
      activeV21Policy?.defaultShiftId,
      activeV21Policy?.allowMultipleShiftsPerDay,
      todayCompanyDate,
    ]
  );

  const {
    autoSelectedShiftId,
    requiresExplicitSelection: requiresExplicitShiftSelection,
  } = useMemo(() => resolveShiftSelectionRequirement(applicableShifts), [applicableShifts]);

  useEffect(() => {
    if (!shiftAssignmentsLoaded && (role === 'employee' || role === 'manager')) return;
    if (applicableShifts.length === 1) {
      setSelectedShiftId(autoSelectedShiftId);
    } else if (applicableShifts.length > 1) {
      setSelectedShiftId((prev) =>
        prev && applicableShifts.some((s) => s.shiftId === prev) ? prev : null
      );
    } else {
      setSelectedShiftId(null);
    }
  }, [shiftAssignmentsLoaded, role, applicableShifts, autoSelectedShiftId]);

  const todayShiftRecords = useMemo(() => {
    if (!user?.employeeId) return [];
    const empLow = user.employeeId.toLowerCase();
    return attendanceHistory.filter(
      (r) =>
        r.date === todayCompanyDate &&
        r.employeeId?.toLowerCase() === empLow &&
        r.recordKind !== 'multi_shift_rollup'
    );
  }, [attendanceHistory, user?.employeeId, todayCompanyDate]);

  const todayAttendanceDoc = useMemo(() => {
    if (!user?.employeeId) return null;
    const empLow = user.employeeId.toLowerCase();
    if (applicableShifts.length > 1) {
      if (!selectedShiftId) return null;
      return (
        todayShiftRecords.find((r) => r.shiftId === selectedShiftId) ||
        attendanceHistory.find(
          (r) =>
            r.employeeId?.toLowerCase() === empLow &&
            r.shiftId === selectedShiftId &&
            r.checkIn &&
            !r.checkOut
        ) ||
        null
      );
    }
    return (
      attendanceHistory.find(
        (r) =>
          r.employeeId?.toLowerCase() === empLow &&
          r.checkIn &&
          !r.checkOut &&
          r.recordKind !== 'multi_shift_rollup'
      ) ||
      todayShiftRecords[0] ||
      attendanceHistory.find(
        (r) =>
          r.date === todayCompanyDate &&
          r.employeeId?.toLowerCase() === empLow &&
          r.recordKind !== 'multi_shift_rollup'
      ) ||
      null
    );
  }, [attendanceHistory, todayShiftRecords, user?.employeeId, todayCompanyDate, applicableShifts.length, selectedShiftId]);

  const activeBreakId = todayAttendanceDoc?.activeBreakId ?? null;
  const todayBreaks = useMemo(
    () => (Array.isArray(todayAttendanceDoc?.breaks) ? todayAttendanceDoc!.breaks : []),
    [todayAttendanceDoc]
  );
  const totalBreakMinutes = Number(todayAttendanceDoc?.totalBreakMinutes ?? 0);

  const submitOvertime = useCallback(
    async (payload: { date: string; shiftId?: string; reason: string }): Promise<OvertimeRequestDoc> => {
      const res = await submitOvertimeApi(payload);
      return res.request;
    },
    []
  );

  const reviewOvertime = useCallback(
    async (requestId: string, decision: 'Approved' | 'Rejected', remarks?: string): Promise<void> => {
      await reviewOvertimeApi({ requestId, decision, remarks });
    },
    []
  );

  const managerTeamIdsSignature = useMemo(
    () =>
      role === 'manager'
        ? employees
          .map((e) => e.employeeId)
          .filter(Boolean)
          .sort()
          .join(',')
        : '',
    [role, employees]
  );

  // Dedicated overtime subscription keyed on managerTeamIdsSignature so team OT requests always hydrate
  useEffect(() => {
    if (!isAuthenticated || !companyId || !user?.employeeId || !isPolicyReady) return;
    if (role === 'manager' && !managerTeamIdsSignature) return;
    let cancelled = false;
    const teamIds = role === 'manager' ? managerTeamIdsSignature.split(',').filter(Boolean) : undefined;
    const unsubOt = dbService.subscribeOvertimeRequests(
      { companyId, role, employeeId: user.employeeId, teamEmployeeIds: teamIds },
      (reqs) => {
        if (!cancelled) setOvertimeRequests(reqs);
      },
      {
        onError: (err) => {
          console.warn('Overtime listener error:', err);
        },
      }
    );
    return () => {
      cancelled = true;
      unsubOt();
    };
  }, [isAuthenticated, companyId, role, user?.employeeId, isPolicyReady, managerTeamIdsSignature]);

  // Hydrate non-realtime leave_balances once role scope (and manager's team IDs) are available
  useEffect(() => {
    if (!isAuthenticated || !companyId || !user?.employeeId) {
      return;
    }
    if (role === 'manager' && !managerTeamIdsSignature) {
      return;
    }
    let cancelled = false;
    const teamIds = role === 'manager' ? managerTeamIdsSignature.split(',').filter(Boolean) : [];
    void Promise.all([
      dbService.getLeaveBalances(companyId, role, user.employeeId, teamIds),
      dbService.getLeaveLedger(companyId, { companyId, role, employeeId: user.employeeId }),
    ])
      .then(([balances, ledger]) => {
        if (!cancelled) {
          setEmployeeBalancesMap(balances);
          setLeaveLedger(ledger);
        }
      })
      .catch((err) => console.warn('Leave balances sync warning:', err));

    return () => {
      cancelled = true;
    };
  }, [isAuthenticated, companyId, role, user?.employeeId, managerTeamIdsSignature]);

  // Synchronize today's punch UI strictly from server-verified company-timezone today record (scoped to selectedShiftId when multi-shift)
  useEffect(() => {
    if (!user?.employeeId || !isPolicyReady) return;
    const todayRecord = todayAttendanceDoc;

    if (todayRecord && todayRecord.checkIn) {
      setIsCheckedIn(true);
      setCheckInTime(todayRecord.checkIn);
      setCheckInLocation(todayRecord.locationData || null);

      if (todayRecord.checkOut) {
        setIsCheckedOut(true);
        setCheckOutTime(todayRecord.checkOut);
        setCheckOutLocation(todayRecord.checkOutLocationData || null);
        setWorkingDurationSeconds((todayRecord.workingMinutes || 0) * 60);
      } else {
        setIsCheckedOut(false);
        setCheckOutTime(null);
        setCheckOutLocation(null);
        const startMs = (todayRecord as any).checkInTimestampMs;
        if (typeof startMs === 'number') {
          setWorkingDurationSeconds(Math.max(0, Math.floor((Date.now() - startMs) / 1000)));
        }
      }

      setTimelineItems([
        {
          id: 'tl-in',
          time: todayRecord.checkIn,
          title: `Checked In (${todayRecord.status})`,
          description: todayRecord.location || 'Verified location',
          type: 'check-in',
          completed: true,
          location: todayRecord.location,
          mapsUrl: todayRecord.mapsUrl,
        },
        {
          id: 'tl-out',
          time: todayRecord.checkOut || '05:30 PM',
          title: todayRecord.checkOut ? 'Checked Out' : 'Check Out (Scheduled)',
          description: todayRecord.checkOut
            ? todayRecord.checkOutLocation || 'Shift completed'
            : 'Expected shift end: 05:30 PM',
          type: 'check-out',
          completed: Boolean(todayRecord.checkOut),
          location: todayRecord.checkOutLocation,
          mapsUrl: todayRecord.checkOutMapsUrl,
        },
      ]);
    } else {
      setIsCheckedIn(false);
      setIsCheckedOut(false);
      setCheckInTime(null);
      setCheckOutTime(null);
      setCheckInLocation(null);
      setCheckOutLocation(null);
      setWorkingDurationSeconds(0);
      const startLabel = formatMinutesTo12hClock(
        parseHhMmToMinutes(attendanceCalendarPolicy.shiftStart) ?? 9 * 60
      );
      const endLabel = formatMinutesTo12hClock(
        parseHhMmToMinutes(attendanceCalendarPolicy.shiftEnd) ?? 17 * 60 + 30
      );
      const cutoffLabel = formatLateCutoffLabel(attendanceCalendarPolicy);
      setTimelineItems([
        {
          id: 'tl-in',
          time: startLabel,
          title: 'Check In (Scheduled)',
          description: `Office shift starts ${startLabel} (grace cutoff ${cutoffLabel})`,
          type: 'check-in',
          completed: false,
        },
        {
          id: 'tl-out',
          time: endLabel,
          title: 'Check Out (Scheduled)',
          description: 'Standard shift end',
          type: 'check-out',
          completed: false,
        },
      ]);
    }
  }, [todayAttendanceDoc, user?.employeeId, attendanceCalendarPolicy, isPolicyReady]);

  // Live ticker while checked in
  useEffect(() => {
    let interval: ReturnType<typeof setInterval>;
    if (isCheckedIn && !isCheckedOut) {
      interval = setInterval(() => {
        setWorkingDurationSeconds((prev) => prev + 1);
      }, 1000);
    }
    return () => clearInterval(interval);
  }, [isCheckedIn, isCheckedOut]);

  const formatDuration = (totalSecs: number) => {
    const hrs = Math.floor(totalSecs / 3600);
    const mins = Math.floor((totalSecs % 3600) / 60);
    const secs = totalSecs % 60;
    return `${hrs}h ${String(mins).padStart(2, '0')}m ${String(secs).padStart(2, '0')}s`;
  };

  const todayStatus: 'Not Checked In' | 'Present' | 'Day Completed' = !isCheckedIn
    ? 'Not Checked In'
    : !isCheckedOut
      ? 'Present'
      : 'Day Completed';

  // Real browser geolocation WITHOUT silent office fallback on error
  const acquireLocation = (manualLocation?: Partial<CheckInLocation>): Promise<CheckInLocation> => {
    return new Promise((resolve, reject) => {
      if (
        manualLocation &&
        typeof manualLocation.latitude === 'number' &&
        typeof manualLocation.longitude === 'number' &&
        isValidGpsCoordinates(manualLocation.latitude, manualLocation.longitude)
      ) {
        const geo = previewTenantGeofence({
          lat: manualLocation.latitude,
          lng: manualLocation.longitude,
          geofencePolicy: activeV21Policy?.geofencePolicy || null,
        });
        if (!geo.isValid) {
          const msg = 'Valid live GPS coordinates are required.';
          setLocationError(msg);
          reject(new Error(msg));
          return;
        }
        resolve({
          latitude: manualLocation.latitude,
          longitude: manualLocation.longitude,
          accuracy: manualLocation.accuracy || 15,
          address: manualLocation.address || 'Live GPS Location',
          ...(manualLocation.city ? { city: manualLocation.city } : {}),
          locationType: manualLocation.locationType || 'Office',
          siteName: manualLocation.siteName,
          notes: manualLocation.notes,
          source:
            manualLocation.source === 'Browser Geolocation'
              ? 'Browser Geolocation'
              : 'GPS (High Accuracy)',
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true }),
          mapsUrl: `https://www.google.com/maps?q=${manualLocation.latitude},${manualLocation.longitude}`,
          isWithinGeofence: geo.isWithin,
          ...(geo.distance !== null ? { geofenceDistance: geo.distance } : {}),
          permittedRadius: geo.permittedRadius,
        });
        return;
      }

      if (typeof navigator === 'undefined' || !navigator.geolocation) {
        const msg = 'Geolocation is not supported by this browser. Enable GPS to mark attendance.';
        setLocationError(msg);
        reject(new Error(msg));
        return;
      }

      navigator.geolocation.getCurrentPosition(
        (position) => {
          const lat = position.coords.latitude;
          const lng = position.coords.longitude;
          const geo = previewTenantGeofence({
            lat,
            lng,
            geofencePolicy: activeV21Policy?.geofencePolicy || null,
          });
          resolve({
            latitude: lat,
            longitude: lng,
            accuracy: Math.round(position.coords.accuracy || 20),
            address: `Lat ${lat.toFixed(5)}, Lng ${lng.toFixed(5)}`,
            city: 'GPS Fix',
            locationType: 'Office',
            source: 'GPS (High Accuracy)',
            timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true }),
            mapsUrl: `https://www.google.com/maps?q=${lat},${lng}`,
            isWithinGeofence: user?.geofenceEnabled === false ? true : geo.isWithin,
            ...(geo.distance !== null ? { geofenceDistance: geo.distance } : {}),
            permittedRadius: geo.permittedRadius,
          });
        },
        (err) => {
          const msg =
            err?.code === 1
              ? 'Location permission denied. Enable GPS access to mark attendance.'
              : 'Unable to acquire live GPS location. Retry with GPS enabled.';
          setLocationError(msg);
          reject(new Error(msg));
        },
        { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
      );
    });
  };

  const resolveBreakLocationPayload = useCallback(
    async (
      explicitLoc?: CheckInLocation | null,
      targetShiftId?: string
    ): Promise<CheckInLocation | null> => {
      if (explicitLoc) return explicitLoc;
      const shiftId = targetShiftId || todayAttendanceDoc?.shiftId;
      let shiftsPool = activeV21Shifts;
      if (shiftsPool.length === 0 && companyId) {
        const v21 = await dbService.getEffectiveAttendancePolicyV21(companyId, todayCompanyDate);
        if (Array.isArray(v21?.shifts)) {
          shiftsPool = v21.shifts;
          setActiveV21Shifts(v21.shifts);
        }
      }
      const matchedShift =
        (shiftId ? shiftsPool.find((s) => s.shiftId === shiftId) : shiftsPool[0]) || shiftsPool[0];
      const requireLoc =
        Boolean(matchedShift?.breakPolicy?.requireLocationOnBreak) &&
        user?.geofenceEnabled !== false;
      if (!requireLoc) {
        return null;
      }
      setIsTrackingLocation(true);
      try {
        return await acquireLocation();
      } finally {
        setIsTrackingLocation(false);
      }
    },
    [activeV21Shifts, companyId, todayCompanyDate, todayAttendanceDoc?.shiftId, user?.geofenceEnabled]
  );

  const startBreak = useCallback(
    async (options?: { shiftId?: string; location?: CheckInLocation | null }) => {
      if (breakActionInFlightRef.current) return;
      const targetShiftId = options?.shiftId ?? selectedShiftId ?? todayAttendanceDoc?.shiftId;
      if (applicableShifts.length > 1 && !targetShiftId) {
        throw new Error('Multiple shifts apply today. Please select a shift before starting a break.');
      }
      breakActionInFlightRef.current = true;
      setIsBreakLoading(true);
      try {
        const resolvedLoc = await resolveBreakLocationPayload(options?.location, targetShiftId);
        const idempotencyKey = `brk_in_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        await punchAttendanceApi({
          action: 'break_start',
          idempotencyKey,
          ...(targetShiftId ? { shiftId: targetShiftId } : {}),
          location: resolvedLoc,
        });
      } finally {
        breakActionInFlightRef.current = false;
        setIsBreakLoading(false);
      }
    },
    [selectedShiftId, todayAttendanceDoc?.shiftId, applicableShifts.length, resolveBreakLocationPayload]
  );

  const endBreak = useCallback(
    async (options?: { shiftId?: string; location?: CheckInLocation | null }) => {
      if (breakActionInFlightRef.current) return;
      const targetShiftId = options?.shiftId ?? selectedShiftId ?? todayAttendanceDoc?.shiftId;
      if (applicableShifts.length > 1 && !targetShiftId) {
        throw new Error('Multiple shifts apply today. Please select a shift before ending a break.');
      }
      breakActionInFlightRef.current = true;
      setIsBreakLoading(true);
      try {
        const resolvedLoc = await resolveBreakLocationPayload(options?.location, targetShiftId);
        const idempotencyKey = `brk_out_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        await punchAttendanceApi({
          action: 'break_end',
          idempotencyKey,
          ...(targetShiftId ? { shiftId: targetShiftId } : {}),
          location: resolvedLoc,
        });
      } finally {
        breakActionInFlightRef.current = false;
        setIsBreakLoading(false);
      }
    },
    [selectedShiftId, todayAttendanceDoc?.shiftId, applicableShifts.length, resolveBreakLocationPayload]
  );

  const checkIn = async (
    manualLocation?: Partial<CheckInLocation>,
    shiftIdOverride?: string
  ): Promise<CheckInLocation> => {
    const targetShiftId = shiftIdOverride ?? selectedShiftId ?? undefined;
    if (applicableShifts.length > 1 && !targetShiftId) {
      const msg = 'Multiple shifts apply today. Please select a shift before checking in.';
      setLocationError(msg);
      throw new Error(msg);
    }
    const attempt = punchCoordinatorRef.current!.beginAttempt('check-in', targetShiftId);
    if (!attempt.allowed) {
      throw new Error('Attendance check-in is already in progress. Please wait.');
    }
    setIsTrackingLocation(true);
    setLocationError(null);
    let apiCalled = false;
    try {
      const loc = await acquireLocation(manualLocation);
      apiCalled = true;
      const res = await punchAttendanceApi<{ record: DailyAttendanceRecord }>({
        action: 'check-in',
        ...(targetShiftId ? { shiftId: targetShiftId } : {}),
        location: loc,
        idempotencyKey: attempt.idempotencyKey,
      });
      const rec = res.record;
      punchCoordinatorRef.current!.completeSuccess();
      setAttendanceHistory((prev) => {
        const filtered = prev.filter((r) => r.id !== rec.id);
        return [rec, ...filtered];
      });
      addNotification(
        rec.status === 'Half Day Leave' ? 'Check-In: Half Day Leave Marked' : 'Attendance Marked (On Time)',
        `Server verified check-in at ${rec.checkIn} (${rec.status}).`,
        'attendance'
      );
      return (rec.locationData as CheckInLocation) || loc;
    } catch (err: any) {
      punchCoordinatorRef.current!.completeFailure(err, apiCalled);
      const msg = err?.message || 'Check-in failed.';
      setLocationError(msg);
      addNotification('Check-In Blocked', msg, 'attendance');
      throw err;
    } finally {
      setIsTrackingLocation(false);
    }
  };

  const refreshLocation = async (): Promise<CheckInLocation> => {
    const loc = await acquireLocation();
    setCheckInLocation(loc);
    return loc;
  };

  const checkOut = async (
    manualLocation?: Partial<CheckInLocation>,
    shiftIdOverride?: string
  ): Promise<CheckInLocation> => {
    const targetShiftId = shiftIdOverride ?? selectedShiftId ?? todayAttendanceDoc?.shiftId ?? undefined;
    if (applicableShifts.length > 1 && !targetShiftId) {
      const msg = 'Multiple shifts apply today. Please select a shift before checking out.';
      setLocationError(msg);
      throw new Error(msg);
    }
    const attempt = punchCoordinatorRef.current!.beginAttempt('check-out', targetShiftId);
    if (!attempt.allowed) {
      throw new Error('Attendance check-out is already in progress. Please wait.');
    }
    setIsTrackingLocation(true);
    setLocationError(null);
    let apiCalled = false;
    try {
      const loc = await acquireLocation(manualLocation);
      apiCalled = true;
      const res = await punchAttendanceApi<{ record: DailyAttendanceRecord }>({
        action: 'check-out',
        ...(targetShiftId ? { shiftId: targetShiftId } : {}),
        location: loc,
        idempotencyKey: attempt.idempotencyKey,
      });
      const rec = res.record;
      punchCoordinatorRef.current!.completeSuccess();
      setAttendanceHistory((prev) => prev.map((r) => (r.id === rec.id ? rec : r)));
      addNotification(
        'Check-Out Recorded',
        `Shift completed at ${rec.checkOut} (${rec.workingHours} worked).`,
        'attendance'
      );
      return (rec.checkOutLocationData as CheckInLocation) || loc;
    } catch (err: any) {
      punchCoordinatorRef.current!.completeFailure(err, apiCalled);
      const msg = err?.message || 'Check-out failed.';
      setLocationError(msg);
      addNotification('Check-Out Blocked', msg, 'attendance');
      throw err;
    } finally {
      setIsTrackingLocation(false);
    }
  };

  const resetDay = () => {
    addNotification(
      'Protected Record',
      'Attendance punches are server-locked. Submit a Regularization Request for corrections.',
      'system'
    );
  };

  const addTimelineNote = (title: string, description: string) => {
    const now = new Date();
    setTimelineItems((prev) => [
      ...prev,
      {
        id: `tl-${Date.now()}`,
        time: now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true }),
        title,
        description,
        type: 'meeting',
        completed: true,
      },
    ]);
  };

  const getEmployeeLeaveBalances = (employeeId?: string): EmployeeLeaveBalanceBreakdown => {
    const id = employeeId || user?.employeeId || '';
    const existing = employeeBalancesMap[id];
    if (existing) return existing;
    return effectiveLeavePolicy ? ZERO_BALANCES : LEGACY_DEFAULT_BALANCES;
  };

  const personalBreakdown = getEmployeeLeaveBalances(user?.employeeId);
  const CATEGORY_COLORS = ['#123B66', '#2D6A9F', '#0F766E', '#7C3AED', '#B45309'];
  const leaveBalances: LeaveBalance[] = useMemo(() => {
    if (effectiveLeavePolicy && Array.isArray(effectiveLeavePolicy.categories)) {
      const enabled = effectiveLeavePolicy.categories.filter((c) => c.enabled);
      if (enabled.length > 0) {
        return enabled.map((cat, idx) => {
          const catBal = personalBreakdown.categories?.[cat.code];
          const legacyKey =
            cat.code === 'CL'
              ? 'casualLeave'
              : cat.code === 'SL'
                ? 'sickLeave'
                : cat.code === 'EL'
                  ? 'earnedLeave'
                  : null;
          const legacyBal = legacyKey ? personalBreakdown[legacyKey] : undefined;
          return {
            type: cat.name,
            categoryCode: cat.code,
            available: Number(catBal?.available ?? legacyBal?.available ?? 0),
            total: Number(catBal?.creditedTotal ?? legacyBal?.total ?? 0),
            used: Number(catBal?.used ?? legacyBal?.used ?? 0),
            pendingReserved: Number(catBal?.pendingReserved ?? 0),
            color: CATEGORY_COLORS[idx % CATEGORY_COLORS.length],
          };
        });
      }
    }
    return [
      {
        type: 'Casual Leave',
        categoryCode: 'CL',
        ...personalBreakdown.casualLeave,
        color: initialLeaveBalances[0].color,
      },
      {
        type: 'Sick Leave',
        categoryCode: 'SL',
        ...personalBreakdown.sickLeave,
        color: initialLeaveBalances[1].color,
      },
      {
        type: 'Earned Leave',
        categoryCode: 'EL',
        ...personalBreakdown.earnedLeave,
        color: initialLeaveBalances[2].color,
      },
    ];
  }, [effectiveLeavePolicy, personalBreakdown]);

  const refreshLeaveBalancesAndLedger = useCallback(async () => {
    if (!companyId || !user?.employeeId) return;
    const teamIds = role === 'manager' ? managerTeamIdsSignature.split(',').filter(Boolean) : [];
    const [updatedBal, updatedLedger] = await Promise.all([
      dbService.getLeaveBalances(companyId, role, user.employeeId, teamIds),
      dbService.getLeaveLedger(companyId, { companyId, role, employeeId: user.employeeId }),
    ]);
    setEmployeeBalancesMap(updatedBal);
    setLeaveLedger(updatedLedger);
  }, [companyId, role, user?.employeeId, managerTeamIdsSignature]);

  const applyLeave = async (request: Omit<LeaveRequest, 'id' | 'status' | 'appliedDate'>) => {
    if (!companyId || !user?.employeeId) return;
    const res = await submitLeaveRequestApi<{ success: boolean; request: LeaveRequest }>({
      category: request.category,
      categoryCode: request.categoryCode,
      leaveType: request.leaveType,
      fromDate: request.fromDate,
      toDate: request.toDate,
      permissionTime: request.permissionTime,
      days: request.days,
      reason: request.reason,
      attachmentName: request.attachmentName,
      attachmentPath: request.attachmentPath,
      attachmentContentType: request.attachmentContentType,
      attachmentSizeBytes: request.attachmentSizeBytes,
    });
    if (res.request) {
      setLeaveRequests((prev) => [res.request, ...prev.filter((r) => r.id !== res.request.id)]);
    }
    await refreshLeaveBalancesAndLedger();
    addNotification(
      request.category === 'Permission' ? 'Permission Request Sent' : 'Leave Application Submitted',
      `Your ${request.leaveType} request (${request.fromDate}) is pending review.`,
      'leave'
    );
  };

  const cancelLeaveRequest = async (id: string) => {
    if (!companyId) return;
    await cancelLeaveRequestApi(id);
    setLeaveRequests((prev) => prev.filter((r) => r.id !== id));
    await refreshLeaveBalancesAndLedger();
    addNotification('Leave Request Cancelled', 'Your pending leave application was cancelled.', 'leave');
  };

  const requestLeaveCancellation = async (payload: {
    requestId: string;
    mode?: 'full' | 'half_day' | 'partial';
    selectedDates?: string[];
    cancelDays?: number;
    reason: string;
  }) => {
    if (!companyId) return;
    const res = await requestLeaveCancellationApi(payload);
    if (res?.request) {
      setLeaveRequests((prev) =>
        prev.map((r) => (r.id === res.request.id ? { ...r, ...res.request } : r))
      );
    }
    addNotification(
      'Leave Cancellation Requested',
      `Cancellation request submitted for leave ${payload.requestId}.`,
      'leave'
    );
  };

  const reviewLeaveCancellation = async (
    requestId: string,
    decision: 'Approved' | 'Rejected',
    remarks?: string
  ) => {
    if (!companyId) return;
    const res = await reviewLeaveCancellationApi({ requestId, decision, remarks });
    if (res?.request) {
      setLeaveRequests((prev) =>
        prev.map((r) => (r.id === res.request.id ? { ...r, ...res.request } : r))
      );
    }
    await refreshLeaveBalancesAndLedger();
    void refreshCompOffData();
    addNotification(
      `Leave Cancellation ${decision}`,
      `Leave cancellation request ${requestId} was ${decision.toLowerCase()}.`,
      'leave'
    );
  };

  const approveLeave = async (id: string, adminRemarks?: string) => {
    await approvalActionApi({
      entity: 'leave',
      requestId: id,
      decision: 'Approved',
      remarks: adminRemarks,
    });
    await refreshLeaveBalancesAndLedger();
    void refreshCompOffData();
    addNotification('Leave Approved', `Leave request ${id} approved securely.`, 'leave');
  };

  const rejectLeave = async (id: string, adminRemarks?: string) => {
    await approvalActionApi({
      entity: 'leave',
      requestId: id,
      decision: 'Rejected',
      remarks: adminRemarks,
    });
    await refreshLeaveBalancesAndLedger();
    addNotification('Leave Rejected', `Leave request ${id} rejected.`, 'leave');
  };

  const applyRegularization = async (
    req: Omit<RegularizationRequest, 'id' | 'status' | 'appliedDate' | 'reviewedBy' | 'reviewedAt' | 'adminRemarks'>
  ) => {
    if (!companyId || !user?.employeeId) return;

    const reqShiftId = req.shiftId ? String(req.shiftId).trim() : '';
    const duplicate = regularizationRequests.find((r) => {
      if (r.employeeId !== user.employeeId || r.date !== req.date) return false;
      if (r.status !== 'Pending' && r.status !== 'Approved') return false;
      if (reqShiftId && r.shiftId) {
        return String(r.shiftId).trim() === reqShiftId;
      }
      return true;
    });
    if (duplicate) {
      throw new Error(
        `A ${duplicate.status} regularization request already exists for ${req.date}${reqShiftId ? ` (${reqShiftId})` : ''}.`
      );
    }

    const res = await submitRegularizationApi<{ success: boolean; request: RegularizationRequest }>({
      date: req.date,
      ...(reqShiftId ? { shiftId: reqShiftId } : {}),
      punchType: req.punchType,
      requestedCheckIn: req.requestedCheckIn,
      requestedCheckOut: req.requestedCheckOut,
      category: req.category,
      reason: req.reason,
    });
    if (res.request) {
      setRegularizationRequests((prev) => [res.request, ...prev.filter((r) => r.id !== res.request.id)]);
    }
    addNotification(
      'Regularization Submitted',
      `Attendance correction request for ${req.date} submitted for review.`,
      'attendance'
    );
  };

  const upsertCompOffCreditState = (credit: CompOffCredit) => {
    setCompOffCredits((prev) => [credit, ...prev.filter((c) => c.id !== credit.id)]);
  };

  const awardSundayCompOff = async (employeeId: string, date: string): Promise<CompOffCredit> => {
    const res = await compOffActionApi<{ success: boolean; credit: CompOffCredit }>({
      action: 'earn_sunday',
      employeeId,
      date,
    });
    upsertCompOffCreditState(res.credit);
    void refreshCompOffData();
    addNotification('Comp Off Awarded', `Awarded 1 Comp Off credit to ${employeeId} for Sunday ${date}.`, 'leave');
    return res.credit;
  };

  const rejectSundayCompOff = async (
    employeeId: string,
    date: string,
    rejectionReason: string
  ): Promise<CompOffCredit> => {
    const res = await compOffActionApi<{ success: boolean; credit: CompOffCredit }>({
      action: 'reject_sunday',
      employeeId,
      date,
      rejectionReason,
    });
    upsertCompOffCreditState(res.credit);
    void refreshCompOffData();
    addNotification(
      'Sunday Attendance Rejected',
      `Sunday Comp Off claim for ${employeeId} (${date}) was rejected.`,
      'leave'
    );
    return res.credit;
  };

  const generateCompOffPayout = async (
    employeeId: string,
    monthKey: string,
    remarks?: string
  ): Promise<CompOffPayout> => {
    const res = await compOffActionApi<{ success: boolean; payout: CompOffPayout }>({
      action: 'generate_payout',
      employeeId,
      monthKey,
      remarks,
    });
    await refreshCompOffData();
    addNotification(
      'Comp Off Payout Generated',
      `Month-end Comp Off cash payout ₹${res.payout.totalPayoutAmount.toFixed(2)} processed for ${employeeId} (${monthKey}).`,
      'system'
    );
    return res.payout;
  };

  const approveRegularization = async (id: string, adminRemarks?: string) => {
    await approvalActionApi({
      entity: 'regularization',
      requestId: id,
      decision: 'Approved',
      remarks: adminRemarks,
    });
    addNotification('Regularization Approved', `Correction request ${id} approved.`, 'attendance');
  };

  const rejectRegularization = async (id: string, adminRemarks?: string) => {
    await approvalActionApi({
      entity: 'regularization',
      requestId: id,
      decision: 'Rejected',
      remarks: adminRemarks,
    });
    addNotification('Regularization Rejected', `Correction request ${id} rejected.`, 'attendance');
  };

  const pendingRegularizationCount = regularizationRequests.filter((r) => r.status === 'Pending').length;

  const toggleTaskStatus = (id: string) => {
    setTasks((prev) =>
      prev.map((t) =>
        t.id === id
          ? {
            ...t,
            status: t.status === 'Completed' ? 'In Progress' : 'Completed',
            category: t.status === 'Completed' ? 'Today' : 'Completed',
          }
          : t
      )
    );
  };

  const addTask = (newTask: Omit<TaskItem, 'id'>) => {
    const item: TaskItem = { ...newTask, id: `TSK-${Date.now()}` };
    setTasks((prev) => [item, ...prev]);
    addNotification('New Task Created', `Task "${item.title}" added.`, 'task');
  };

  const unreadNotificationCount = notifications.filter((n) => !n.read).length;
  const markNotificationAsRead = (id: string) =>
    setNotifications((prev) => prev.map((n) => (n.id === id ? { ...n, read: true } : n)));
  const markAllNotificationsAsRead = () =>
    setNotifications((prev) => prev.map((n) => ({ ...n, read: true })));

  // Server-enforced Admin Employee Management operations
  const addEmployee = async (empPayload: any) => {
    const res = await adminEmployeesApi<{ employee: EmployeeDirectoryItem; tempPassword: string }>({
      action: 'create',
      payload: empPayload,
    });
    addNotification('Employee Account Created', `${res.employee.fullName} (${res.employee.employeeId}) provisioned securely.`, 'system');
    return res;
  };

  const updateEmployee = async (idOrEmpId: string, updates: any) => {
    const target = employees.find((e) => e.id === idOrEmpId || e.employeeId === idOrEmpId);
    const employeeId = target?.employeeId || idOrEmpId;
    await adminEmployeesApi({
      action: 'update',
      payload: { ...updates, employeeId },
    });
    addNotification('Employee Updated', `Directory record ${employeeId} updated.`, 'system');
  };

  const deleteEmployee = async (
    idOrEmpId: string,
    options?: { relievingDate?: string; relieveReason?: string; relieveNotes?: string }
  ) => {
    const target = employees.find((e) => e.id === idOrEmpId || e.employeeId === idOrEmpId);
    const employeeId = target?.employeeId || idOrEmpId;
    const effectiveRelievingDate =
      options?.relievingDate || getCompanyDateString(attendanceCalendarPolicy?.timezone);
    await adminEmployeesApi({
      action: 'set_status',
      payload: {
        employeeId,
        status: 'Inactive',
        relievingDate: effectiveRelievingDate,
        ...(options?.relieveReason ? { relieveReason: options.relieveReason } : {}),
        ...(options?.relieveNotes ? { relieveNotes: options.relieveNotes } : {}),
      },
    });
    addNotification(
      'Employee Deactivated & Relieved',
      `Account ${employeeId} marked Inactive (relieving date: ${effectiveRelievingDate}) and access revoked.`,
      'system'
    );
  };

  const toggleEmployeeStatus = async (idOrEmpId: string) => {
    const target = employees.find((e) => e.id === idOrEmpId || e.employeeId === idOrEmpId);
    if (!target) return;
    const nextStatus = target.status === 'Inactive' ? 'Active' : 'Inactive';
    await adminEmployeesApi({
      action: 'set_status',
      payload: {
        employeeId: target.employeeId,
        status: nextStatus,
        ...(nextStatus === 'Inactive'
          ? { relievingDate: getCompanyDateString(attendanceCalendarPolicy?.timezone) }
          : {}),
      },
    });
    addNotification(
      nextStatus === 'Active' ? 'Employee Activated' : 'Employee Deactivated',
      `${target.fullName} (${target.employeeId}) status set to ${nextStatus}.`,
      'system'
    );
  };

  const toggleEmployeeGeofence = async (idOrEmpId: string) => {
    const target = employees.find((e) => e.id === idOrEmpId || e.employeeId === idOrEmpId);
    if (!target) return;
    await adminEmployeesApi({
      action: 'toggle_geofence',
      payload: { employeeId: target.employeeId, geofenceEnabled: target.geofenceEnabled === false },
    });
  };

  const resetEmployeePassword = async (
    empId: string
  ): Promise<{ tempPassword: string; claimsSyncPending?: boolean; warning?: string }> => {
    const res = await adminEmployeesApi<{
      tempPassword: string;
      claimsSyncPending?: boolean;
      warning?: string;
    }>({
      action: 'reset_password',
      payload: { employeeId: empId },
    });
    addNotification('Temporary Password Issued', `Password reset generated for ${empId}.`, 'system');
    return {
      tempPassword: res.tempPassword,
      claimsSyncPending: Boolean(res.claimsSyncPending),
      warning: res.warning,
    };
  };

  const importEmployees = async (rows: any[]) => {
    const res = await adminEmployeesApi<{
      created: Array<{ employeeId: string; fullName: string; tempPassword: string }>;
      errors: Array<{ employeeId: string; reason: string }>;
    }>({
      action: 'bulk_import',
      employees: rows,
    });
    addNotification(
      'Bulk Import Completed',
      `Created ${res.created.length} accounts (${res.errors.length} skipped).`,
      'system'
    );
    return res;
  };

  const clearAllData = () => {
    addNotification(
      'Protected Action',
      'Bulk database wipe from the client browser is disabled for security.',
      'system'
    );
  };

  const getEmployeeTodayStatus = useCallback(
    (employee: EmployeeDirectoryItem): ResolvedDailyStatusResult => {
      const nowParts = getCompanyNowParts(attendanceCalendarPolicy?.timezone);
      const empIdLower = (employee.employeeId || '').trim().toLowerCase();
      const hist = attendanceHistory.find(
        (h) =>
          (h.employeeId || '').trim().toLowerCase() === empIdLower &&
          normalizeToIsoDateString(h.date) === nowParts.dateStr
      );
      const leavesForDate = leaveRequests.filter((l) => {
        if ((l.employeeId || '').trim().toLowerCase() !== empIdLower) return false;
        const f = normalizeToIsoDateString(l.fromDate);
        const t = normalizeToIsoDateString(l.toDate) || f;
        return Boolean(f && nowParts.dateStr >= f && nowParts.dateStr <= t);
      });
      const regsForDate = regularizationRequests.filter(
        (r) =>
          (r.employeeId || '').trim().toLowerCase() === empIdLower &&
          normalizeToIsoDateString(r.date) === nowParts.dateStr
      );
      const compOffCreditsForDate = compOffCredits.filter(
        (c) =>
          (c.employeeId || '').trim().toLowerCase() === empIdLower &&
          normalizeToIsoDateString(c.earnedDate) === nowParts.dateStr
      );
      return resolveDailyAttendanceStatus({
        employee,
        dateStr: nowParts.dateStr,
        nowIst: { dateStr: nowParts.dateStr, minutesSinceMidnight: nowParts.hour * 60 + nowParts.minute },
        policy: attendanceCalendarPolicy,
        leavePolicy: effectiveLeavePolicy,
        attendanceRecord: hist || null,
        leavesForDate,
        regularizationsForDate: regsForDate,
        compOffCreditsForDate,
      });
    },
    [attendanceHistory, leaveRequests, regularizationRequests, attendanceCalendarPolicy, effectiveLeavePolicy, compOffCredits]
  );

  return (
    <AttendanceContext.Provider
      value={{
        isCheckedIn,
        isCheckedOut,
        checkInTime,
        checkOutTime,
        checkInLocation,
        checkOutLocation,
        isTrackingLocation,
        locationError,
        workingDuration: formatDuration(workingDurationSeconds),
        workingDurationSeconds,
        todayStatus,
        checkIn,
        refreshLocation,
        checkOut,
        resetDay,
        timelineItems,
        addTimelineNote,
        attendanceHistory,
        leaveBalances,
        leaveLedger,
        effectiveLeavePolicy,
        leaveRequests,
        getEmployeeLeaveBalances,
        applyLeave,
        cancelLeaveRequest,
        requestLeaveCancellation,
        reviewLeaveCancellation,
        approveLeave,
        rejectLeave,
        regularizationRequests,
        pendingRegularizationCount,
        applyRegularization,
        approveRegularization,
        rejectRegularization,
        compOffCredits,
        compOffPayouts,
        overtimeRequests,
        activeV21Policy,
        activeV21Shifts,
        assignedShifts,
        applicableShifts,
        hasNoValidShiftAssignment,
        requiresExplicitShiftSelection,
        selectedShiftId,
        setSelectedShiftId,
        todayShiftRecords,
        selectedShiftRecord: todayAttendanceDoc,
        shiftAssignmentsError,
        activeBreakId,
        todayBreaks,
        totalBreakMinutes,
        isBreakLoading,
        startBreak,
        endBreak,
        submitOvertime,
        reviewOvertime,
        isLoadingCompOffHistory,
        compOffHistoryError,
        hasLoadedFullCompOffHistory,
        loadHistoricalCompOffData,
        awardSundayCompOff,
        rejectSundayCompOff,
        generateCompOffPayout,
        attendanceCalendarPolicy,
        isPolicyReady,
        policyLoadError,
        retryAttendancePolicyLoad,
        refreshAttendanceSettings,
        getEmployeeTodayStatus,
        tasks,
        toggleTaskStatus,
        addTask,
        notifications,
        unreadNotificationCount,
        markNotificationAsRead,
        markAllNotificationsAsRead,
        addNotification,
        employees,
        addEmployee,
        updateEmployee,
        deleteEmployee,
        toggleEmployeeStatus,
        toggleEmployeeGeofence,
        resetEmployeePassword,
        importEmployees,
        clearAllData,
      }}
    >
      {children}
    </AttendanceContext.Provider>
  );
};

export const useAttendance = () => {
  const context = useContext(AttendanceContext);
  if (!context) {
    throw new Error('useAttendance must be used within an AttendanceProvider');
  }
  return context;
};
