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

export interface SaasCompanyBrandingMetadata {
  logoPath: string;
  logoVersion: number;
  logoContentType: string;
  logoSizeBytes: number;
  logoUpdatedAt: string;
  logoUpdatedBy: string;
}

export type StorageWarningLevel = 'none' | 'warning_80' | 'warning_90' | 'blocked_100';

export interface StorageCategoryBytes {
  branding: number;
  claims: number;
  avatars: number;
  leaves: number;
  other?: number;
}

export interface StorageQuotaRequestRecord {
  id?: string;
  requestId: string;
  companyId: string;
  companyName: string;
  requestedByEmployeeId: string;
  currentQuotaBytes: number | null;
  currentUsedBytes: number;
  requestedQuotaBytes: number;
  approvedQuotaBytes?: number | null;
  reason: string;
  status: 'Pending' | 'Approved' | 'Rejected';
  resolutionNote?: string;
  resolvedBy?: string;
  resolvedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CompanyStorageStatusResponse {
  success: boolean;
  companyId: string;
  storageQuotaBytes: number | null;
  storageUsedBytes: number;
  storageReservedBytes: number;
  storageFileCount: number;
  storageCategoryBytes: StorageCategoryBytes;
  storageReconciledAt: string | null;
  usagePercent: number;
  warningLevel: StorageWarningLevel;
  requests: StorageQuotaRequestRecord[];
}

export interface SaasCompanySummary {
  companyId: string;
  companyName: string;
  status: 'Active' | 'Suspended';
  packageType: 'HRMS Standard' | 'HRMS + Claims';
  claimsEnabled: boolean;
  adminEmployeeId: string;
  branding?: SaasCompanyBrandingMetadata | null;
  storageQuotaBytes?: number | null;
  storageUsedBytes?: number;
  storageReservedBytes?: number;
  storageFileCount?: number;
  storageCategoryBytes?: StorageCategoryBytes;
  storageReconciledAt?: string | null;
  usagePercent?: number;
  warningLevel?: StorageWarningLevel;
  createdAt: string | null;
  updatedAt: string | null;
}

export async function fetchCompanyStorageStatusApi(): Promise<CompanyStorageStatusResponse> {
  const token = await getBearerToken();
  const res = await fetch('/api/auth/account?op=storage-status', {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  return parseApiResponse(res);
}

export async function reserveStorageQuotaApi(payload: {
  category: 'avatars' | 'claims' | 'leaves';
  storagePath: string;
  fileSizeBytes: number;
}): Promise<{
  success: boolean;
  reservationId: string;
  usedBytes: number;
  reservedBytes: number;
  quotaBytes: number | null;
  usagePercent: number;
  warningLevel: StorageWarningLevel;
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/auth/account?op=storage-reserve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
  return parseApiResponse(res);
}

export async function commitStorageReservationApi(payload: {
  reservationId: string;
  storagePath: string;
}): Promise<{
  success: boolean;
  alreadyCommitted: boolean;
  actualBytes: number;
  usedBytes: number;
  quotaBytes: number | null;
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/auth/account?op=storage-commit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
  return parseApiResponse(res);
}

export async function abortStorageReservationApi(reservationId: string): Promise<{ success: boolean }> {
  const token = await getBearerToken();
  const res = await fetch('/api/auth/account?op=storage-abort', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ reservationId }),
  });
  return parseApiResponse(res);
}

export async function deleteTenantStorageObjectApi(storagePath: string): Promise<{
  success: boolean;
  deleted: boolean;
  releasedBytes: number;
  storageUsedBytes: number;
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/auth/account?op=storage-delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ storagePath }),
  });
  return parseApiResponse(res);
}

export async function requestAdditionalStorageApi(payload: {
  requestedQuotaBytes: number;
  reason: string;
}): Promise<{ success: boolean; request: StorageQuotaRequestRecord }> {
  const token = await getBearerToken();
  const res = await fetch('/api/auth/account?op=storage-request', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
  return parseApiResponse(res);
}

export async function reconcileCompanyStorageApi(): Promise<{
  success: boolean;
  companyId: string;
  storageUsedBytes: number;
  storageFileCount: number;
  storageCategoryBytes: StorageCategoryBytes;
  reconciledAt: string;
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/auth/account?op=storage-reconcile', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({}),
  });
  return parseApiResponse(res);
}

export async function setSaasCompanyStorageQuotaApi(
  companyId: string,
  storageQuotaBytes: number | null
): Promise<{ success: boolean; companyId: string; storageQuotaBytes: number | null }> {
  const token = await getBearerToken();
  const res = await fetch('/api/saas', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: 'set_company_storage_quota', companyId, storageQuotaBytes }),
  });
  return parseApiResponse(res);
}

export async function reconcileSaasCompanyStorageApi(
  companyId?: string
): Promise<{ success: boolean; reconciledCount?: number; results: Array<Record<string, any>> }> {
  const token = await getBearerToken();
  const res = await fetch('/api/saas', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: 'reconcile_company_storage', ...(companyId ? { companyId } : {}) }),
  });
  return parseApiResponse(res);
}

export async function listSaasStorageRequestsApi(): Promise<{
  success: boolean;
  requests: StorageQuotaRequestRecord[];
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/saas?action=list_storage_requests', {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  return parseApiResponse(res);
}

export async function resolveSaasStorageRequestApi(payload: {
  requestId: string;
  decision: 'approve' | 'reject';
  approvedQuotaBytes?: number;
  resolutionNote?: string;
}): Promise<{ success: boolean; request: StorageQuotaRequestRecord }> {
  const token = await getBearerToken();
  const res = await fetch('/api/saas', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: 'resolve_storage_request', ...payload }),
  });
  return parseApiResponse(res);
}

export interface PublicCompanyBrandingResponse {
  found: boolean;
  branding: {
    companyId: string;
    displayName: string;
    logoPath: string | null;
    logoVersion: number;
  } | null;
}

export async function fetchPublicCompanyBrandingApi(
  companyCode: string,
  signal?: AbortSignal
): Promise<PublicCompanyBrandingResponse> {
  const res = await fetch(
    `/api/auth/login?op=branding&companyCode=${encodeURIComponent(companyCode.trim().toUpperCase())}`,
    {
      method: 'GET',
      signal,
    }
  );
  return parseApiResponse<PublicCompanyBrandingResponse>(res);
}

export async function listSaasCompaniesApi(cursor?: string): Promise<{
  success: boolean;
  companies: SaasCompanySummary[];
  hasMore: boolean;
  nextCursor: string | null;
}> {
  const token = await getBearerToken();
  const qs = cursor ? `?action=list_companies&cursor=${encodeURIComponent(cursor)}` : '?action=list_companies';
  const res = await fetch(`/api/saas${qs}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  return parseApiResponse(res);
}

export async function createSaasCompanyApi(payload: {
  companyId: string;
  companyName: string;
  packageType: 'HRMS Standard' | 'HRMS + Claims';
  adminEmployeeId?: string;
  adminName?: string;
  adminEmail?: string;
  timezone?: string;
  logo?: {
    fileName?: string;
    contentType?: string;
    dataBase64: string;
  } | null;
}): Promise<{
  success: boolean;
  company: SaasCompanySummary;
  adminProvisioning: {
    companyCode: string;
    employeeId: string;
    tempPassword: string;
    mustChangePassword: boolean;
  };
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/saas', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: 'create_company', ...payload }),
  });
  return parseApiResponse(res);
}

export async function uploadSaasCompanyLogoApi(
  companyId: string,
  logo: { fileName?: string; contentType?: string; dataBase64: string }
): Promise<{
  success: boolean;
  companyId: string;
  branding: SaasCompanyBrandingMetadata;
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/saas', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: 'upload_company_logo', companyId, logo }),
  });
  return parseApiResponse(res);
}

export async function removeSaasCompanyLogoApi(
  companyId: string
): Promise<{
  success: boolean;
  companyId: string;
  branding: null;
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/saas', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: 'remove_company_logo', companyId }),
  });
  return parseApiResponse(res);
}

export async function activateSaasCompanyApi(companyId: string): Promise<{ success: boolean }> {
  const token = await getBearerToken();
  const res = await fetch('/api/saas', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: 'activate_company', companyId }),
  });
  return parseApiResponse(res);
}

export async function suspendSaasCompanyApi(companyId: string, reason: string): Promise<{ success: boolean }> {
  const token = await getBearerToken();
  const res = await fetch('/api/saas', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: 'suspend_company', companyId, reason }),
  });
  return parseApiResponse(res);
}

export async function resetSaasCompanyAdminPasswordApi(
  companyId: string,
  adminEmployeeId: string
): Promise<{ success: boolean; tempPassword: string; adminEmployeeId: string; companyId: string }> {
  const token = await getBearerToken();
  const res = await fetch('/api/saas', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: 'reset_company_admin_password', companyId, adminEmployeeId }),
  });
  return parseApiResponse(res);
}
