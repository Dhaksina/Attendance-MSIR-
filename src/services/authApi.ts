import { getFirebaseAuth } from '../lib/firebase';

async function parseApiResponse<T>(res: Response): Promise<T> {
  let payload: any = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  if (!res.ok) {
    throw new Error(payload?.error || `Request failed (${res.status}).`);
  }
  return payload as T;
}

async function getBearerToken(): Promise<string> {
  const auth = getFirebaseAuth();
  const currentUser = auth?.currentUser;
  if (!currentUser) {
    throw new Error('Authentication session required. Please sign in again.');
  }
  return currentUser.getIdToken();
}

export async function loginWithIdPasswordApi(params: {
  companyCode: string;
  loginId: string;
  password: string;
}): Promise<{ customToken: string; mustChangePassword: boolean }> {
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return parseApiResponse<{ customToken: string; mustChangePassword: boolean }>(res);
}

export async function changeOwnPasswordApi(params: {
  currentPassword: string;
  newPassword: string;
}): Promise<{ success: boolean; customToken: string }> {
  const token = await getBearerToken();
  const res = await fetch('/api/auth/change-password', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(params),
  });
  return parseApiResponse<{ success: boolean; customToken: string }>(res);
}

export async function adminEmployeesApi<T = any>(body: {
  action: 'create' | 'update' | 'set_status' | 'reset_password' | 'bulk_import' | 'toggle_geofence';
  payload?: Record<string, any>;
  employees?: Record<string, any>[];
}): Promise<T> {
  const token = await getBearerToken();
  const res = await fetch('/api/admin/employees', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  return parseApiResponse<T>(res);
}

export async function punchAttendanceApi<T = any>(body: {
  action: 'check-in' | 'check-out';
  location: Record<string, any>;
}): Promise<T> {
  const token = await getBearerToken();
  const res = await fetch('/api/attendance/punch', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  return parseApiResponse<T>(res);
}

export async function approvalActionApi<T = any>(body: {
  entity: 'leave' | 'regularization';
  requestId: string;
  decision: 'Approved' | 'Rejected';
  remarks?: string;
}): Promise<T> {
  const token = await getBearerToken();
  const res = await fetch('/api/approvals/action', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  return parseApiResponse<T>(res);
}

export async function submitClaimApi<T = { success: boolean; claim: any }>(body: {
  action: 'draft' | 'submit' | 'resubmit';
  claimMonthKey: string;
  visits: any[];
  idempotencyKey?: string;
}): Promise<T> {
  const token = await getBearerToken();
  const res = await fetch('/api/claims/submit', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  return parseApiResponse<T>(res);
}

export async function reviewClaimApi<T = { success: boolean; claim: any }>(body: {
  claimId: string;
  action:
    | 'manager_approve'
    | 'manager_reject'
    | 'manager_return'
    | 'admin_edit'
    | 'admin_approve'
    | 'admin_partial_approve'
    | 'admin_reject'
    | 'admin_return';
  comments?: string;
  reductionReason?: string;
  expenseEdits?: Array<{
    expenseId: string;
    approvedAmount: number;
    approvedPaise?: number;
    reductionReason?: string;
  }>;
  idempotencyKey?: string;
}): Promise<T> {
  const token = await getBearerToken();
  const res = await fetch('/api/claims/review', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  return parseApiResponse<T>(res);
}

export async function siteAllowanceApi<T = { success: boolean; claim: any; run?: any }>(body: {
  action: 'generate' | 'adjust' | 'reject';
  employeeId?: string;
  claimMonthKey?: string;
  claimId?: string;
  approvedAmount?: number;
  approvedPaise?: number;
  reason?: string;
  idempotencyKey?: string;
}): Promise<T> {
  const token = await getBearerToken();
  const res = await fetch('/api/claims/site-allowance', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  return parseApiResponse<T>(res);
}

export async function advanceActionApi<T = { success: boolean; advance: any }>(
  body: Record<string, any>
): Promise<T> {
  const token = await getBearerToken();
  const res = await fetch('/api/claims/advances', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  return parseApiResponse<T>(res);
}

export async function recordClaimPaymentApi<
  T = { success: boolean; payment: any; claim: any },
>(body: {
  claimId: string;
  amountPaid: number;
  amountPaidPaise?: number;
  paymentDate: string;
  paymentMode: 'Cash' | 'Bank Transfer' | 'UPI';
  referenceNo?: string;
  remarks?: string;
  idempotencyKey?: string;
}): Promise<T> {
  const token = await getBearerToken();
  const res = await fetch('/api/claims/payments', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  return parseApiResponse<T>(res);
}

export async function updateClaimsSettingsApi<T = { success: boolean; settings: any }>(
  settings: Record<string, any>,
  idempotencyKey?: string
): Promise<T> {
  const token = await getBearerToken();
  const res = await fetch('/api/claims/settings', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(idempotencyKey ? { settings, idempotencyKey } : { settings }),
  });
  return parseApiResponse<T>(res);
}

export async function submitLeaveRequestApi<T = { success: boolean; request: any }>(body: {
  category?: 'Leave' | 'Permission';
  leaveType: string;
  fromDate: string;
  toDate: string;
  permissionTime?: string;
  days?: number;
  reason: string;
  attachmentName?: string;
}): Promise<T> {
  const token = await getBearerToken();
  const res = await fetch('/api/approvals/action', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ action: 'submit_leave', ...body }),
  });
  return parseApiResponse<T>(res);
}

export async function cancelLeaveRequestApi<T = { success: boolean; requestId: string }>(
  requestId: string
): Promise<T> {
  const token = await getBearerToken();
  const res = await fetch('/api/approvals/action', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ action: 'cancel_leave', requestId }),
  });
  return parseApiResponse<T>(res);
}

export async function submitRegularizationApi<T = { success: boolean; request: any }>(body: {
  date: string;
  punchType: string;
  requestedCheckIn: string;
  requestedCheckOut: string;
  category: string;
  reason: string;
}): Promise<T> {
  const token = await getBearerToken();
  const res = await fetch('/api/approvals/action', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ action: 'submit_regularization', ...body }),
  });
  return parseApiResponse<T>(res);
}

export async function compOffActionApi<T = { success: boolean; credit?: any; payout?: any }>(body: {
  action: 'earn_sunday' | 'reject_sunday' | 'earn_weekly_off' | 'reject_weekly_off' | 'generate_payout';
  employeeId: string;
  date?: string;
  rejectionReason?: string;
  monthKey?: string;
  remarks?: string;
}): Promise<T> {
  const token = await getBearerToken();
  const res = await fetch('/api/attendance/comp-off', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  return parseApiResponse<T>(res);
}

export async function updateOwnProfileApi(body: {
  phone?: string;
  email?: string;
  avatarUrl?: string;
}): Promise<{
  success: boolean;
  profile: { phone?: string; email?: string; avatarUrl?: string; updatedAt: string };
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/profile/update', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  return parseApiResponse(res);
}

export async function updateAttendanceSettingsApi(body: {
  companyId?: string;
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
  holidays?: Array<{ date: string; name: string; type: 'National' | 'Regional' | 'Company' }>;
  officeLatitude?: number;
  officeLongitude?: number;
}): Promise<{ success: boolean; settings: Record<string, any> }> {
  const token = await getBearerToken();
  const res = await fetch('/api/admin/settings', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  return parseApiResponse(res);
}

export async function triggerAbsenceProcessingApi(targetDate?: string): Promise<{
  success: boolean;
  result: Record<string, any>;
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/attendance/punch', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      action: 'process_absences',
      ...(targetDate ? { targetDate } : {}),
    }),
  });
  return parseApiResponse(res);
}

export async function fetchAbsenceProcessingRunsApi(): Promise<{
  success: boolean;
  runs: Array<Record<string, any>>;
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/attendance/punch', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ action: 'get_absence_runs' }),
  });
  return parseApiResponse(res);
}
