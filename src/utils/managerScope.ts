import {
  CompOffCredit,
  DailyAttendanceRecord,
  EmployeeDirectoryItem,
  LeaveRequest,
  OvertimeRequestDoc,
  RegularizationRequest,
} from '../types';
import { getPendingSundayAttendanceApprovals } from './compOffHelpers';

/**
 * Verifies whether an employee reports to a manager strictly via normalized immutable managerEmployeeId.
 * Never falls back to mutable manager display names.
 */
export const isEmployeeAssignedToManager = (
  employeeOrManagerField?: Pick<EmployeeDirectoryItem, 'managerEmployeeId' | 'manager'> | string,
  managerEmployeeIdOrName?: string
): boolean => {
  if (!employeeOrManagerField || !managerEmployeeIdOrName) return false;
  const targetMgrUpper = managerEmployeeIdOrName.trim().toUpperCase();
  if (!targetMgrUpper) return false;

  if (typeof employeeOrManagerField === 'object') {
    if (!employeeOrManagerField.managerEmployeeId) return false;
    return employeeOrManagerField.managerEmployeeId.trim().toUpperCase() === targetMgrUpper;
  }

  return employeeOrManagerField.trim().toUpperCase() === targetMgrUpper;
};

/**
 * Returns all employees assigned to a specific manager by immutable managerEmployeeId.
 */
export const getAssignedEmployeesForManager = (
  employees: EmployeeDirectoryItem[],
  managerEmployeeId: string
): EmployeeDirectoryItem[] => {
  if (!managerEmployeeId) return [];
  const targetMgrId = managerEmployeeId.trim().toLowerCase();
  return employees.filter((emp) => {
    if (emp.employeeId.trim().toLowerCase() === targetMgrId) return false;
    if (emp.managerEmployeeId) {
      return emp.managerEmployeeId.trim().toLowerCase() === targetMgrId;
    }
    return false;
  });
};

/**
 * Validates whether a caller has authorization to approve/reject a specific request.
 * Note: Authoritative enforcement is also performed server-side in /api/approvals/action.
 */
export const validateManagerApprovalPermission = (
  req: { employeeId?: string; employeeName?: string },
  employees: EmployeeDirectoryItem[],
  caller: { employeeId?: string; name?: string; role?: string }
): { allowed: boolean; reason?: string } => {
  if (
    req.employeeId &&
    caller.employeeId &&
    req.employeeId.toLowerCase() === caller.employeeId.toLowerCase()
  ) {
    return {
      allowed: false,
      reason:
        'Self-Approval Restricted: You cannot approve your own request.',
    };
  }

  if (caller.role === 'admin') {
    return { allowed: true };
  }

  if (caller.role !== 'manager' || !caller.employeeId) {
    return {
      allowed: false,
      reason: 'Unauthorized: Manager or Admin role is required.',
    };
  }

  const targetEmployee = employees.find(
    (e) => req.employeeId && e.employeeId.toLowerCase() === req.employeeId.toLowerCase()
  );

  if (!targetEmployee) {
    return {
      allowed: false,
      reason: 'Employee record not found in your assigned team.',
    };
  }

  if (
    !targetEmployee.managerEmployeeId ||
    targetEmployee.managerEmployeeId.toLowerCase() !== caller.employeeId.toLowerCase()
  ) {
    return {
      allowed: false,
      reason: `Unauthorized: ${targetEmployee.fullName} does not report to you (${caller.employeeId}).`,
    };
  }

  return { allowed: true };
};

export interface ManagerPendingBadgeCounts {
  pendingLeavesAndPermissions: number;
  pendingLeaveCancellations: number;
  pendingRegularizations: number;
  pendingOvertime: number;
  pendingSundays: number;
  total: number;
}

function dedupeById<T extends { id?: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const id = item?.id ? String(item.id).trim() : '';
    if (id) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    out.push(item);
  }
  return out;
}

/**
 * Single source of truth for Manager pending approval badge counts across
 * all five queues, enforcing assigned-team scope, self-exclusion, and ID deduplication.
 */
export function computeManagerPendingBadgeCounts(params: {
  role?: string | null;
  managerEmployeeId?: string | null;
  employees: EmployeeDirectoryItem[];
  leaveRequests: LeaveRequest[];
  regularizationRequests: RegularizationRequest[];
  overtimeRequests: OvertimeRequestDoc[];
  attendanceHistory: DailyAttendanceRecord[];
  compOffCredits: CompOffCredit[];
  weeklyOffDays?: number[];
  holidays?: Parameters<typeof getPendingSundayAttendanceApprovals>[0]['holidays'];
}): ManagerPendingBadgeCounts {
  const {
    role,
    managerEmployeeId,
    employees,
    leaveRequests,
    regularizationRequests,
    overtimeRequests,
    attendanceHistory,
    compOffCredits,
    weeklyOffDays,
    holidays,
  } = params;

  const mgrLower = String(managerEmployeeId || '').trim().toLowerCase();
  if (!mgrLower) {
    return {
      pendingLeavesAndPermissions: 0,
      pendingLeaveCancellations: 0,
      pendingRegularizations: 0,
      pendingOvertime: 0,
      pendingSundays: 0,
      total: 0,
    };
  }

  const assignedIds = new Set(
    getAssignedEmployeesForManager(employees, mgrLower).map((e) => e.employeeId.trim().toLowerCase())
  );
  const isAssignedNonSelf = (empId?: string | null): boolean => {
    const empLower = String(empId || '').trim().toLowerCase();
    return Boolean(empLower) && empLower !== mgrLower && assignedIds.has(empLower);
  };

  const uniqueLeaves = dedupeById(leaveRequests);
  const pendingLeavesAndPermissions = uniqueLeaves.filter(
    (l) => l.status === 'Pending' && isAssignedNonSelf(l.employeeId)
  ).length;
  const pendingLeaveCancellations = uniqueLeaves.filter(
    (l) => l.status === 'Approved' && l.cancellationStatus === 'Pending' && isAssignedNonSelf(l.employeeId)
  ).length;

  const pendingRegularizations = dedupeById(regularizationRequests).filter(
    (r) => r.status === 'Pending' && isAssignedNonSelf(r.employeeId)
  ).length;

  const pendingOvertime = dedupeById(overtimeRequests).filter(
    (o) => o.status === 'Pending' && isAssignedNonSelf(o.employeeId)
  ).length;

  const employeeMetaById = new Map(
    employees.map((e) => [
      e.employeeId.trim().toLowerCase(),
      { joiningDate: e.joiningDate, relievingDate: e.relievingDate, status: e.status },
    ])
  );
  const pendingSundays =
    role === 'manager'
      ? getPendingSundayAttendanceApprovals({
          attendanceHistory,
          compOffCredits,
          allowedEmployeeIds: assignedIds,
          excludeEmployeeId: managerEmployeeId || undefined,
          weeklyOffDays,
          holidays,
          employeeById: employeeMetaById,
        }).length
      : 0;

  return {
    pendingLeavesAndPermissions,
    pendingLeaveCancellations,
    pendingRegularizations,
    pendingOvertime,
    pendingSundays,
    total:
      pendingLeavesAndPermissions +
      pendingLeaveCancellations +
      pendingRegularizations +
      pendingOvertime +
      pendingSundays,
  };
}
