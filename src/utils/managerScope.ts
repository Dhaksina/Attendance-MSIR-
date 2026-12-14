import { EmployeeDirectoryItem } from '../types';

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
