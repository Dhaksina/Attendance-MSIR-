import type {
  AttendanceShiftDefinition,
  DailyAttendanceRecord,
  EmployeeShiftAssignmentDoc,
  OvertimeRequestDoc,
} from '../types';

export type AssignmentLifecycleStatus = 'Active' | 'Upcoming' | 'Expired';

export function classifyAssignmentStatus(
  assignment: Pick<EmployeeShiftAssignmentDoc, 'effectiveFrom' | 'effectiveTo'>,
  todayIso: string
): AssignmentLifecycleStatus {
  if (assignment.effectiveFrom > todayIso) return 'Upcoming';
  if (assignment.effectiveTo && assignment.effectiveTo < todayIso) return 'Expired';
  return 'Active';
}

export function resolveEmployeeApplicableShifts(params: {
  assignments: EmployeeShiftAssignmentDoc[];
  policyShifts: AttendanceShiftDefinition[];
  defaultShiftId?: string | null;
  allowMultipleShiftsPerDay?: boolean;
  todayIso: string;
}): {
  shifts: AttendanceShiftDefinition[];
  hasExplicitAssignments: boolean;
  hasNoValidAssignment: boolean;
} {
  const { assignments, policyShifts, defaultShiftId, allowMultipleShiftsPerDay, todayIso } = params;
  const shiftMap = new Map<string, AttendanceShiftDefinition>();
  for (const s of policyShifts) {
    shiftMap.set(s.shiftId, s);
  }

  const activeAssignments = assignments
    .filter((a) => classifyAssignmentStatus(a, todayIso) === 'Active')
    .sort((a, b) => Number(a.slotOrder || 1) - Number(b.slotOrder || 1));

  if (activeAssignments.length > 0) {
    const resolved: AttendanceShiftDefinition[] = [];
    const seen = new Set<string>();
    for (const a of activeAssignments) {
      const def = shiftMap.get(a.shiftId);
      if (def && !seen.has(def.shiftId)) {
        seen.add(def.shiftId);
        resolved.push(def);
      }
    }
    const capped = allowMultipleShiftsPerDay ? resolved : resolved.slice(0, 1);
    return {
      shifts: capped,
      hasExplicitAssignments: true,
      hasNoValidAssignment: capped.length === 0,
    };
  }

  // Fallback to company default shift when no active custom assignment exists
  if (policyShifts.length > 0) {
    const defShift =
      (defaultShiftId ? shiftMap.get(defaultShiftId) : undefined) || policyShifts[0];
    return {
      shifts: defShift ? [defShift] : [],
      hasExplicitAssignments: false,
      hasNoValidAssignment: !defShift,
    };
  }

  return {
    shifts: [],
    hasExplicitAssignments: false,
    hasNoValidAssignment: false,
  };
}

export function resolveShiftSelectionRequirement(
  applicableShifts: AttendanceShiftDefinition[]
): {
  autoSelectedShiftId: string | null;
  requiresExplicitSelection: boolean;
} {
  if (applicableShifts.length === 1) {
    return {
      autoSelectedShiftId: applicableShifts[0].shiftId,
      requiresExplicitSelection: false,
    };
  }
  if (applicableShifts.length > 1) {
    return {
      autoSelectedShiftId: null,
      requiresExplicitSelection: true,
    };
  }
  return {
    autoSelectedShiftId: null,
    requiresExplicitSelection: false,
  };
}

export type OvertimeControlState =
  | { kind: 'none' }
  | { kind: 'rollup_deferred' }
  | { kind: 'approved'; minutes: number }
  | { kind: 'pending'; minutes: number }
  | { kind: 'rejected'; minutes: number; remarks?: string }
  | { kind: 'requestable'; minutes: number };

export function resolveOvertimeControlState(
  row: Pick<
    DailyAttendanceRecord,
    'recordKind' | 'overtimeMinutes' | 'approvedOvertimeMinutes' | 'overtimeStatus'
  >,
  otReq: Pick<
    OvertimeRequestDoc,
    'status' | 'calculatedOvertimeMinutes' | 'approvedOvertimeMinutes' | 'remarks'
  > | null | undefined
): OvertimeControlState {
  if (row.recordKind === 'multi_shift_rollup') {
    return { kind: 'rollup_deferred' };
  }
  const otMins = Number(otReq?.calculatedOvertimeMinutes ?? row.overtimeMinutes ?? 0);
  if (otReq) {
    if (otReq.status === 'Approved') {
      return {
        kind: 'approved',
        minutes: Number(otReq.approvedOvertimeMinutes ?? row.approvedOvertimeMinutes ?? otMins),
      };
    }
    if (otReq.status === 'Pending') {
      return { kind: 'pending', minutes: otMins };
    }
    if (otReq.status === 'Rejected') {
      return {
        kind: 'rejected',
        minutes: otMins,
        remarks: otReq.remarks || undefined,
      };
    }
  }
  // Never block Request OT when attendance.overtimeStatus === 'Pending' before an overtime_requests doc exists
  if (otMins > 0) {
    return { kind: 'requestable', minutes: otMins };
  }
  return { kind: 'none' };
}

const OT_STATUS_PRIORITY: Record<string, number> = {
  Approved: 3,
  Pending: 2,
  Rejected: 1,
};

/**
 * Deterministically maps each (date, shiftId) pair to the latest overtime request
 * for an employee (newest updatedAt/createdAt first, with status & id tie-breakers).
 * Unscoped `date` fallback entries are only populated for requests without a `shiftId`,
 * preventing shift-scoped requests from shadowing other shifts or legacy rows.
 */
export function selectLatestOvertimeRequestMap<
  T extends Pick<OvertimeRequestDoc, 'id' | 'employeeId' | 'date' | 'shiftId' | 'status' | 'createdAt' | 'updatedAt'>
>(overtimeRequests: T[], empIdLower: string): Map<string, T> {
  const filtered = overtimeRequests.filter(
    (ot) => !empIdLower || (ot.employeeId && ot.employeeId.trim().toLowerCase() === empIdLower)
  );
  const sorted = [...filtered].sort((a, b) => {
    const aUpdated = String(a.updatedAt || a.createdAt || '');
    const bUpdated = String(b.updatedAt || b.createdAt || '');
    if (bUpdated !== aUpdated) return bUpdated.localeCompare(aUpdated);

    const aCreated = String(a.createdAt || '');
    const bCreated = String(b.createdAt || '');
    if (bCreated !== aCreated) return bCreated.localeCompare(aCreated);

    const aPrio = OT_STATUS_PRIORITY[a.status] || 0;
    const bPrio = OT_STATUS_PRIORITY[b.status] || 0;
    if (bPrio !== aPrio) return bPrio - aPrio;

    return String(b.id || '').localeCompare(String(a.id || ''));
  });

  const map = new Map<string, T>();
  for (const ot of sorted) {
    const key = `${ot.date}__${ot.shiftId || ''}`;
    if (!map.has(key)) map.set(key, ot);
    if (!ot.shiftId && !map.has(ot.date)) {
      map.set(ot.date, ot);
    }
  }
  return map;
}

export type AttendanceCardStatusTone = 'warning' | 'info' | 'success' | 'danger';
export type AttendanceCardStatusLabel =
  | 'Not Marked'
  | 'Checked In'
  | 'Shift Completed'
  | 'Absent (Below Min Hours)';

export interface AttendanceCardStatusDisplay {
  label: AttendanceCardStatusLabel;
  tone: AttendanceCardStatusTone;
  isBelowMinHoursAbsent: boolean;
}

/**
 * Single source of truth for AttendanceCard status label and tone across
 * all four attendance punch states. `!isCheckedIn` is evaluated first so
 * an unpunched shift always displays `Not Marked` (`warning`).
 */
export function resolveAttendanceCardStatus(params: {
  isCheckedIn: boolean;
  isCheckedOut: boolean;
  todayRecordStatus?: string | null;
}): AttendanceCardStatusDisplay {
  const { isCheckedIn, isCheckedOut, todayRecordStatus } = params;
  if (!isCheckedIn) {
    return {
      label: 'Not Marked',
      tone: 'warning',
      isBelowMinHoursAbsent: false,
    };
  }
  if (isCheckedOut && todayRecordStatus === 'Absent') {
    return {
      label: 'Absent (Below Min Hours)',
      tone: 'danger',
      isBelowMinHoursAbsent: true,
    };
  }
  if (isCheckedOut) {
    return {
      label: 'Shift Completed',
      tone: 'success',
      isBelowMinHoursAbsent: false,
    };
  }
  return {
    label: 'Checked In',
    tone: 'info',
    isBelowMinHoursAbsent: false,
  };
}
