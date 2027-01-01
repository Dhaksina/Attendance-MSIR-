/**
 * Shared UI helper to detect whether an approval target belongs to the
 * currently authenticated user (case-insensitive trimmed employeeId match).
 * Backend authorization remains authoritative.
 */
export function isSelfApprovalRequest(
  requestEmployeeId?: string | null,
  currentUserEmployeeId?: string | null
): boolean {
  const reqId = String(requestEmployeeId || '').trim().toUpperCase();
  const userId = String(currentUserEmployeeId || '').trim().toUpperCase();
  return Boolean(reqId && userId && reqId === userId);
}
