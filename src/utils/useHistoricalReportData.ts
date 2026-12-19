import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DailyAttendanceRecord,
  LeaveRequest,
  RegularizationRequest,
  UserRole,
} from '../types';
import { dbService, ScopedQueryScope } from '../services/dbService';
import { getAttendanceCycleRange } from './dateUtils';
import { resolvePolicyForDate } from './attendanceStatusEngine';
import { AttendanceCalendarPolicyConfig } from './monthlyAttendanceReport';
import { getRollingStartDate, mergeQueryBucketsById } from './queryHelpers';

export interface FetchedHistoricalDataset {
  key: string;
  attendance: DailyAttendanceRecord[];
  leaves: LeaveRequest[];
  regularizations: RegularizationRequest[];
}

export interface SelectHistoricalDatasetParams {
  requiresHistoricalFetch: boolean;
  rangeKey: string;
  fetchedState: FetchedHistoricalDataset | null;
  operationalAttendance: DailyAttendanceRecord[];
  operationalLeaves: LeaveRequest[];
  operationalRegularizations: RegularizationRequest[];
  companyId?: string;
}

export function selectHistoricalReportDataset({
  requiresHistoricalFetch,
  rangeKey,
  fetchedState,
  operationalAttendance,
  operationalLeaves,
  operationalRegularizations,
  companyId,
}: SelectHistoricalDatasetParams): {
  attendanceRecords: DailyAttendanceRecord[];
  leaveRequests: LeaveRequest[];
  regularizationRequests: RegularizationRequest[];
  isHistoricalDataReady: boolean;
} {
  if (!requiresHistoricalFetch) {
    return {
      attendanceRecords: operationalAttendance,
      leaveRequests: operationalLeaves,
      regularizationRequests: operationalRegularizations,
      isHistoricalDataReady: true,
    };
  }

  const activeFetched = fetchedState && fetchedState.key === rangeKey ? fetchedState : null;
  if (!activeFetched) {
    // Never fall back to the 62-day operational cache for an older historical period
    return {
      attendanceRecords: [],
      leaveRequests: [],
      regularizationRequests: [],
      isHistoricalDataReady: false,
    };
  }

  return {
    attendanceRecords: mergeQueryBucketsById<DailyAttendanceRecord>(
      { historical: activeFetched.attendance, operational: operationalAttendance },
      { companyId }
    ),
    leaveRequests: mergeQueryBucketsById<LeaveRequest>(
      { historical: activeFetched.leaves, operational: operationalLeaves },
      { companyId }
    ),
    regularizationRequests: mergeQueryBucketsById<RegularizationRequest>(
      { historical: activeFetched.regularizations, operational: operationalRegularizations },
      { companyId }
    ),
    isHistoricalDataReady: true,
  };
}

export function shouldBlockHistoricalReportOutput(params: {
  isLoadingHistorical: boolean;
  historicalError: string | null;
  isHistoricalDataReady: boolean;
}): boolean {
  return (
    params.isLoadingHistorical ||
    Boolean(params.historicalError) ||
    !params.isHistoricalDataReady
  );
}

export interface UseHistoricalReportDataParams {
  companyId?: string | null;
  role: UserRole;
  employeeId?: string;
  selectedYear: number;
  selectedMonth: number; // 1..12
  calendarPolicy: AttendanceCalendarPolicyConfig;
  operationalAttendance: DailyAttendanceRecord[];
  operationalLeaves: LeaveRequest[];
  operationalRegularizations: RegularizationRequest[];
}

export interface UseHistoricalReportDataResult {
  attendanceRecords: DailyAttendanceRecord[];
  leaveRequests: LeaveRequest[];
  regularizationRequests: RegularizationRequest[];
  isLoadingHistorical: boolean;
  historicalError: string | null;
  requiresHistoricalFetch: boolean;
  isHistoricalDataReady: boolean;
  blockHistoricalReport: boolean;
  retryHistoricalLoad: () => void;
}

export function useHistoricalReportData({
  companyId,
  role,
  employeeId,
  selectedYear,
  selectedMonth,
  calendarPolicy,
  operationalAttendance,
  operationalLeaves,
  operationalRegularizations,
}: UseHistoricalReportDataParams): UseHistoricalReportDataResult {
  const periodRange = useMemo(() => {
    const anchorDate = `${selectedYear}-${String(selectedMonth).padStart(2, '0')}-15`;
    const periodPolicy = resolvePolicyForDate(calendarPolicy, anchorDate);
    const cycleStartDay = periodPolicy.attendanceCycleStartDay ?? calendarPolicy.attendanceCycleStartDay ?? 1;
    return getAttendanceCycleRange(selectedYear, selectedMonth - 1, cycleStartDay);
  }, [selectedYear, selectedMonth, calendarPolicy]);

  const rollingStartDate = useMemo(
    () => getRollingStartDate(calendarPolicy?.timezone, 62),
    [calendarPolicy?.timezone]
  );

  const requiresHistoricalFetch = role === 'admin' || periodRange.startDate < rollingStartDate;
  const rangeKey = `${companyId || ''}:${role}:${employeeId || ''}:${periodRange.startDate}:${periodRange.endDate}`;

  const [fetchedState, setFetchedState] = useState<FetchedHistoricalDataset | null>(null);
  const [isLoadingHistorical, setIsLoadingHistorical] = useState(false);
  const [historicalError, setHistoricalError] = useState<string | null>(null);
  const [retryToken, setRetryToken] = useState(0);
  const lastCompletedFetchRef = useRef<{ key: string; retryToken: number } | null>(null);

  const retryHistoricalLoad = useCallback(() => {
    lastCompletedFetchRef.current = null;
    setRetryToken((t) => t + 1);
  }, []);

  useEffect(() => {
    if (!requiresHistoricalFetch || !companyId || !employeeId) {
      setIsLoadingHistorical(false);
      setHistoricalError(null);
      return;
    }

    if (
      lastCompletedFetchRef.current &&
      lastCompletedFetchRef.current.key === rangeKey &&
      lastCompletedFetchRef.current.retryToken === retryToken
    ) {
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    const scope: ScopedQueryScope = { companyId, role, employeeId };
    setIsLoadingHistorical(true);
    setHistoricalError(null);

    Promise.all([
      dbService.getAttendanceRecords(scope, {
        startDate: periodRange.startDate,
        endDate: periodRange.endDate,
        throwOnError: true,
        signal: controller.signal,
      }),
      dbService.getLeaveRequests(scope, {
        startDate: periodRange.startDate,
        endDate: periodRange.endDate,
        throwOnError: true,
        signal: controller.signal,
      }),
      dbService.getRegularizationRequests(scope, {
        startDate: periodRange.startDate,
        endDate: periodRange.endDate,
        throwOnError: true,
        signal: controller.signal,
      }),
    ])
      .then(([att, leaves, regs]) => {
        if (cancelled || controller.signal.aborted) return;
        lastCompletedFetchRef.current = { key: rangeKey, retryToken };
        setFetchedState({
          key: rangeKey,
          attendance: att,
          leaves,
          regularizations: regs,
        });
        setIsLoadingHistorical(false);
        setHistoricalError(null);
      })
      .catch((err: any) => {
        if (cancelled || controller.signal.aborted || err?.name === 'AbortError') return;
        lastCompletedFetchRef.current = null;
        setFetchedState((prev) => (prev && prev.key === rangeKey ? null : prev));
        setIsLoadingHistorical(false);
        setHistoricalError(
          err?.message || 'Unable to load historical attendance records for the selected period. Please retry.'
        );
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [requiresHistoricalFetch, companyId, role, employeeId, periodRange.startDate, periodRange.endDate, rangeKey, retryToken]);

  const normalizedCompanyId = companyId || undefined;
  const dataset = useMemo(
    () =>
      selectHistoricalReportDataset({
        requiresHistoricalFetch,
        rangeKey,
        fetchedState,
        operationalAttendance,
        operationalLeaves,
        operationalRegularizations,
        companyId: normalizedCompanyId,
      }),
    [
      requiresHistoricalFetch,
      rangeKey,
      fetchedState,
      operationalAttendance,
      operationalLeaves,
      operationalRegularizations,
      normalizedCompanyId,
    ]
  );

  const blockHistoricalReport = shouldBlockHistoricalReportOutput({
    isLoadingHistorical,
    historicalError,
    isHistoricalDataReady: dataset.isHistoricalDataReady,
  });

  return {
    attendanceRecords: dataset.attendanceRecords,
    leaveRequests: dataset.leaveRequests,
    regularizationRequests: dataset.regularizationRequests,
    isLoadingHistorical,
    historicalError,
    requiresHistoricalFetch,
    isHistoricalDataReady: dataset.isHistoricalDataReady,
    blockHistoricalReport,
    retryHistoricalLoad,
  };
}
