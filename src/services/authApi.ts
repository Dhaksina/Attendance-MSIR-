import { getFirebaseAuth } from '../lib/firebase';
import type {
  AttendanceEarlyDeparturePolicy,
  AttendanceGeofencePolicy,
  AttendanceLatePolicy,
  AttendanceMigrationStateDoc,
  AttendancePolicyPointerDoc,
  AttendancePolicyVersionConfig,
  AttendanceShiftDefinition,
  AttendanceShiftWorkingHourThresholds,
  CompanyHolidayConfig,
  LeaveCreditRunRecord,
  LeavePolicyConfig,
  LeavePolicyVersionSnapshot,
} from '../types';

export interface ApiHttpError extends Error {
  status?: number;
  code?: string;
}

async function parseApiResponse<T>(res: Response): Promise<T> {
  let payload: any = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  if (!res.ok) {
    const err = new Error(payload?.error || `Request failed (${res.status}).`) as ApiHttpError;
    err.status = res.status;
    if (payload?.code) err.code = String(payload.code);
    throw err;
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
  action: 'check-in' | 'check-out' | 'break_start' | 'break_end';
  location?: Record<string, any> | null;
  shiftId?: string;
  idempotencyKey?: string;
  eventTimestampMs?: number;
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
  categoryCode?: string;
  leaveType: string;
  fromDate: string;
  toDate: string;
  permissionTime?: string;
  days?: number;
  reason: string;
  attachmentName?: string;
  attachmentPath?: string;
  attachmentContentType?: string;
  attachmentSizeBytes?: number;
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

export async function requestLeaveCancellationApi<T = { success: boolean; request: any }>(body: {
  requestId: string;
  mode?: 'full' | 'half_day' | 'partial';
  selectedDates?: string[];
  cancelDays?: number;
  reason: string;
}): Promise<T> {
  const token = await getBearerToken();
  const res = await fetch('/api/approvals/action', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ action: 'request_leave_cancellation', ...body }),
  });
  return parseApiResponse<T>(res);
}

export async function reviewLeaveCancellationApi<T = { success: boolean; request: any }>(body: {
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
    body: JSON.stringify({ action: 'review_leave_cancellation', ...body }),
  });
  return parseApiResponse<T>(res);
}

export async function submitRegularizationApi<T = { success: boolean; request: any }>(body: {
  date: string;
  shiftId?: string;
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

export async function triggerAbsenceProcessingApi(
  targetDate?: string,
  options?: { retryFailedOnly?: boolean; action?: 'process_absences' | 'retry_failed' }
): Promise<{
  success: boolean;
  result: Record<string, any>;
}> {
  const token = await getBearerToken();
  const action =
    options?.action || (options?.retryFailedOnly ? 'retry_failed' : 'process_absences');
  const res = await fetch('/api/attendance/punch', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      action,
      ...(targetDate ? { targetDate } : {}),
      ...(options?.retryFailedOnly ? { retryFailedOnly: true } : {}),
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

export interface SaasLeaveGovernanceCompanySummary {
  companyId: string;
  companyName: string;
  companyStatus: string;
  policyConfigured: boolean;
  activeVersionId: string | null;
  effectiveFrom: string | null;
  leaveYearType: string | null;
  enabledCategories: Array<{
    code: string;
    name: string;
    enabled: boolean;
    isCustom: boolean;
  }>;
  latestCreditRun: {
    runId: string;
    runType?: string | null;
    status: string;
    periodKey: string | null;
    leaveYearKey: string | null;
    processedCount: number;
    creditedCount: number;
    skippedCount: number;
    failedCount: number;
    startedAt: string | null;
    finishedAt: string | null;
  } | null;
  latestMigrationRun: {
    batchId: string;
    strategy: string | null;
    status: string;
    effectiveFrom: string | null;
    processedCount: number;
    skippedCount: number;
    blockedCount: number;
    createdAt: string | null;
    completedAt: string | null;
  } | null;
  settlementCounts: {
    pendingAdmin: number;
    postponedPendingLeave: number;
    approved: number;
    rejected: number;
    reversed: number;
    total: number;
  };
  healthStatus: 'Healthy' | 'Needs Attention';
  healthIssues: string[];
}

export interface SaasLeaveSchedulerSweepSummary {
  sweepKey: string;
  status: string;
  lastRunId: string | null;
  targetDate: string | null;
  processedCompaniesTotal: number;
  lastProcessedCount: number;
  pausedCount: number;
  failedCount: number;
  lockedCount: number;
  deferredReason: string | null;
  lastError: string | null;
  startedAt: string | null;
  updatedAt: string | null;
  completedAt: string | null;
  deferredAt: string | null;
}

export async function getSaasLeaveGovernanceApi(params?: {
  limit?: number;
  cursor?: string | null;
}): Promise<{
  success: boolean;
  companies: SaasLeaveGovernanceCompanySummary[];
  hasMore: boolean;
  nextCursor: string | null;
}> {
  const token = await getBearerToken();
  const search = new URLSearchParams({ action: 'get_leave_governance' });
  if (params?.limit) search.set('limit', String(params.limit));
  if (params?.cursor) search.set('cursor', params.cursor);
  const res = await fetch(`/api/saas?${search.toString()}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  return parseApiResponse(res);
}

export async function getSaasLeaveSchedulerStatusApi(): Promise<{
  success: boolean;
  sweeps: SaasLeaveSchedulerSweepSummary[];
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/saas?action=get_leave_scheduler_status', {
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

// ============================================================================
// Phase B2: Subscription & Billing Management API Clients
// ============================================================================

export type SubscriptionPackageTier = 'startup' | 'growth' | 'business' | 'business_plus' | 'enterprise';
export type SubscriptionEdition = 'standard' | 'standard_plus_claims';
export type BillingCycleType = 'monthly' | 'annual';
export type PaymentModeType = 'NEFT' | 'IMPS' | 'RTGS' | 'UPI' | 'Cheque';

export interface SubscriptionPlanTemplate {
  planId: string;
  tier: SubscriptionPackageTier;
  tierLabel: string;
  edition: SubscriptionEdition;
  editionLabel: string;
  claimsEnabled: boolean;
  isCustomPricing: boolean;
  monthlyPricePaise: number | null;
  annualPricePaise: number | null;
  employeeLimit: number | null;
  storageAllowanceBytes: number | null;
  isActive: boolean;
  version: number;
  updatedAt?: string;
  updatedBy?: string;
  history?: Array<Record<string, any>>;
}

export interface SupplierBillingConfig {
  legalName: string;
  brandName: string;
  gstin: string;
  pan: string;
  state: string;
  address: string;
  email: string;
  phone: string;
  bankDetails: string;
  upiId: string;
  gstEnabled: boolean;
  gstRatePercent: number | null;
  logoUrl?: string;
  updatedAt?: string;
  updatedBy?: string;
}

export interface CustomerBillingDetails {
  legalName: string;
  billingContactName: string;
  billingEmail: string;
  billingPhone: string;
  address: string;
  city: string;
  state: string;
  pincode: string;
  gstin?: string;
  pan?: string;
  updatedAt?: string;
}

export interface SubscriptionInvoiceRecord {
  invoiceId: string;
  invoiceNumber: string;
  financialYear: string;
  sequenceNumber: number;
  companyId: string;
  companyName: string;
  invoiceType: 'Initial' | 'Renewal' | 'Upgrade' | 'Adjustment';
  status: 'Issued' | 'Payment Verification Pending' | 'Paid' | 'Past Due' | 'Superseded' | 'Cancelled' | 'Expired';
  currency: 'INR';
  issueDate: string;
  dueDate: string;
  billingPeriodStart: string;
  billingPeriodEnd: string;
  packageTier: SubscriptionPackageTier;
  packageTierLabel: string;
  edition: SubscriptionEdition;
  editionLabel: string;
  billingCycle: BillingCycleType;
  maxEmployeeLimit: number | null;
  storageAllowanceBytes: number | null;
  subtotalPaise: number;
  discountPercent: number;
  discountPaise: number;
  taxableAmountPaise: number;
  gstEnabled: boolean;
  gstRatePercent: number;
  gstType: 'CGST_SGST' | 'IGST' | 'NONE';
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  totalTaxPaise: number;
  totalPayablePaise: number;
  supplierSnapshot: Record<string, any>;
  customerSnapshot: Record<string, any>;
  paymentSubmission?: {
    submittedAt: string;
    submittedBy: string;
    paymentMode: PaymentModeType;
    transactionReference: string;
    paymentDate: string;
    amountPaidPaise: number;
    proofStoragePath?: string | null;
    proofFileName?: string | null;
    notes?: string;
    submittedOnTime?: boolean;
  } | null;
  paymentRejection?: {
    rejectedAt: string;
    rejectedBy: string;
    reason: string;
    resubmitDeadline: string;
  } | null;
  paymentVerification?: {
    verifiedAt: string;
    verifiedBy: string;
    paymentMode: PaymentModeType;
    transactionReference: string;
    paymentDate: string;
    amountPaidPaise: number;
    notes?: string;
  } | null;
  supersededByInvoiceId?: string | null;
  supersededInvoiceId?: string | null;
  remindersSent?: string[];
  createdAt?: string;
}

export interface SaasBillingDashboardSummary {
  totalCompanies: number;
  activeSubscriptions: number;
  pendingPaymentCompanies: number;
  suspendedCompanies: number;
  expiredCompanies: number;
  pastDueCompanies: number;
  cancelledCompanies: number;
  contractedMrrPaise: number;
  contractedAnnualValuePaise: number;
  collectedCashTotalPaise: number;
  outstandingInvoicesCount: number;
  outstandingInvoicesPaise: number;
  pendingPaymentVerificationCount: number;
  pendingPaymentVerificationPaise: number;
}

export async function listSaasSubscriptionPlansApi(): Promise<{
  success: boolean;
  plans: SubscriptionPlanTemplate[];
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/saas?action=list_subscription_plans', {
    headers: { Authorization: `Bearer ${token}` },
  });
  return parseApiResponse(res);
}

export async function saveSaasSubscriptionPlanApi(payload: {
  tier: SubscriptionPackageTier;
  edition: SubscriptionEdition;
  monthlyPricePaise: number | null;
  employeeLimit: number | null;
  storageAllowanceBytes: number | null;
  isActive?: boolean;
  reason?: string;
}): Promise<{ success: boolean; plan: SubscriptionPlanTemplate }> {
  const token = await getBearerToken();
  const res = await fetch('/api/saas', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: 'save_subscription_plan', ...payload }),
  });
  return parseApiResponse(res);
}

export async function getSaasBillingConfigApi(): Promise<{
  success: boolean;
  config: SupplierBillingConfig | null;
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/saas?action=get_billing_config', {
    headers: { Authorization: `Bearer ${token}` },
  });
  return parseApiResponse(res);
}

export async function saveSaasBillingConfigApi(
  payload: Partial<SupplierBillingConfig>
): Promise<{ success: boolean; config: SupplierBillingConfig }> {
  const token = await getBearerToken();
  const res = await fetch('/api/saas', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: 'save_billing_config', ...payload }),
  });
  return parseApiResponse(res);
}

export async function assignSaasCompanySubscriptionApi(payload: {
  companyId: string;
  mode: 'assign_existing' | 'onboarding' | 'schedule_price_change' | 'schedule_downgrade';
  packageTier: SubscriptionPackageTier;
  edition: SubscriptionEdition;
  billingCycle: BillingCycleType;
  monthlyPricePaise: number;
  maxEmployeeLimit: number;
  storageAllowanceBytes?: number | null;
  periodStartDate?: string;
  reason?: string;
}): Promise<{
  success: boolean;
  companyId: string;
  subscription: Record<string, any>;
  invoice?: SubscriptionInvoiceRecord | null;
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/saas', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: 'assign_company_subscription', ...payload }),
  });
  return parseApiResponse(res);
}

export async function reissueSaasOnboardingInvoiceApi(payload: {
  companyId: string;
  reason?: string;
}): Promise<{ success: boolean; invoice: SubscriptionInvoiceRecord }> {
  const token = await getBearerToken();
  const res = await fetch('/api/saas', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: 'reissue_onboarding_invoice', ...payload }),
  });
  return parseApiResponse(res);
}

export async function reviewSaasPaymentApi(payload: {
  invoiceId: string;
  decision: 'approve' | 'reject' | 'record_verified';
  paymentMode?: PaymentModeType;
  transactionReference?: string;
  paymentDate?: string;
  amountPaidPaise?: number;
  reason?: string;
  notes?: string;
}): Promise<{ success: boolean; invoice: SubscriptionInvoiceRecord; companyStatus?: string }> {
  const token = await getBearerToken();
  const res = await fetch('/api/saas', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: 'review_payment', ...payload }),
  });
  return parseApiResponse(res);
}

export async function cancelSaasCompanySubscriptionApi(payload: {
  companyId: string;
  reason: string;
}): Promise<{ success: boolean; companyId: string; accessUntil?: string | null }> {
  const token = await getBearerToken();
  const res = await fetch('/api/saas', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: 'cancel_company_subscription', ...payload }),
  });
  return parseApiResponse(res);
}

export async function grantSaasManualOverrideApi(payload: {
  companyId: string;
  days: number;
  reason: string;
}): Promise<{ success: boolean; companyId: string; expiresAt: string; expiresIstDate: string }> {
  const token = await getBearerToken();
  const res = await fetch('/api/saas', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: 'grant_manual_activation_override', ...payload }),
  });
  return parseApiResponse(res);
}

export async function listSaasInvoicesApi(filters?: {
  companyId?: string;
  status?: string;
}): Promise<{ success: boolean; invoices: SubscriptionInvoiceRecord[] }> {
  const token = await getBearerToken();
  const qs = new URLSearchParams({ action: 'list_invoices' });
  if (filters?.companyId) qs.set('companyId', filters.companyId);
  if (filters?.status) qs.set('status', filters.status);
  const res = await fetch(`/api/saas?${qs.toString()}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return parseApiResponse(res);
}

export async function getSaasBillingDashboardApi(): Promise<{
  success: boolean;
  summary: SaasBillingDashboardSummary;
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/saas?action=get_billing_dashboard', {
    headers: { Authorization: `Bearer ${token}` },
  });
  return parseApiResponse(res);
}

export async function getSaasPaymentProofApi(
  invoiceId: string,
  submissionId?: string
): Promise<{
  success: boolean;
  invoiceId: string;
  companyId: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  dataBase64: string;
}> {
  const token = await getBearerToken();
  const qs = new URLSearchParams({ action: 'get_payment_proof', invoiceId });
  if (submissionId) qs.set('submissionId', submissionId);
  const res = await fetch(`/api/saas?${qs.toString()}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return parseApiResponse(res);
}

export async function runSaasBillingAutomationApi(payload?: {
  asOfIstDate?: string;
}): Promise<{
  success: boolean;
  asOfIstDate: string;
  companiesScanned: number;
  renewalInvoicesCreated: number;
  remindersSent: number;
  onboardingExpired: number;
  graceSuspended: number;
  overridesWarned: number;
  overridesExpired: number;
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/saas', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: 'run_billing_automation', ...(payload || {}) }),
  });
  return parseApiResponse(res);
}

export interface CompanyBillingOverviewResponse {
  success: boolean;
  companyId: string;
  companyName: string;
  companyStatus: string;
  restrictedBillingOnly: boolean;
  subscription: Record<string, any> | null;
  billingDetails: CustomerBillingDetails | null;
  employeeUsage: {
    activeCount: number;
    maxLimit: number | null;
    remainingSlots: number | null;
    usagePercent: number;
    warningLevel: 'none' | 'warning_80' | 'blocked_100';
  };
  storage: {
    usedBytes: number;
    quotaBytes: number | null;
  };
  supplierSummary: {
    legalName: string;
    brandName: string;
    bankDetails: string;
    upiId: string;
    email: string;
    phone: string;
    gstEnabled: boolean;
    gstRatePercent: number | null;
  } | null;
  availablePlans: SubscriptionPlanTemplate[];
  invoices: SubscriptionInvoiceRecord[];
}

export async function getCompanyBillingOverviewApi(): Promise<CompanyBillingOverviewResponse> {
  const token = await getBearerToken();
  const res = await fetch('/api/auth/account?op=billing-overview', {
    headers: { Authorization: `Bearer ${token}` },
  });
  return parseApiResponse(res);
}

export async function updateCompanyBillingDetailsApi(
  payload: CustomerBillingDetails
): Promise<{ success: boolean; billingDetails: CustomerBillingDetails }> {
  const token = await getBearerToken();
  const res = await fetch('/api/auth/account?op=billing-update-details', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
  return parseApiResponse(res);
}

export async function submitCompanyBillingPaymentApi(payload: {
  invoiceId: string;
  paymentMode: PaymentModeType;
  transactionReference: string;
  paymentDate: string;
  amountPaidPaise: number;
  notes?: string;
  proof?: {
    fileName: string;
    contentType: string;
    dataBase64: string;
  } | null;
}): Promise<{ success: boolean; invoice: SubscriptionInvoiceRecord }> {
  const token = await getBearerToken();
  const res = await fetch('/api/auth/account?op=billing-submit-payment', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
  return parseApiResponse(res);
}

export async function requestCompanySubscriptionUpgradeApi(payload: {
  targetTier: SubscriptionPackageTier;
  targetEdition: SubscriptionEdition;
  targetBillingCycle?: BillingCycleType;
  notes?: string;
}): Promise<{ success: boolean; invoice: SubscriptionInvoiceRecord; proration: Record<string, any> }> {
  const token = await getBearerToken();
  const res = await fetch('/api/auth/account?op=billing-request-upgrade', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
  return parseApiResponse(res);
}

export async function fetchLeavePolicyApi(): Promise<{
  policy: LeavePolicyConfig | null;
  effectivePolicy?: LeavePolicyConfig | null;
  upcomingPolicy?: LeavePolicyConfig | null;
  companyToday?: string;
  versions: LeavePolicyVersionSnapshot[];
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/admin/settings?op=leave-policy', {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  return parseApiResponse(res);
}

export async function saveLeavePolicyVersionApi(payload: {
  policy: Omit<LeavePolicyConfig, 'companyId' | 'activeVersionId'> & {
    versionId?: string;
    changeReason?: string;
  };
}): Promise<{
  success: boolean;
  policy: LeavePolicyConfig;
  effectivePolicy?: LeavePolicyConfig | null;
  upcomingPolicy?: LeavePolicyConfig | null;
  scheduledFuture?: boolean;
  companyToday?: string;
  version: LeavePolicyVersionSnapshot;
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/admin/settings?op=leave-policy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
  return parseApiResponse(res);
}

export interface LeaveCreditRunHistoryItem extends LeaveCreditRunRecord {
  targetDate?: string;
  creditedCount?: number;
  skippedCount?: number;
  duplicateSkippedCount?: number;
  cycleCursorDate?: string | null;
  hasMoreCycles?: boolean;
}

export interface LeaveCreditExecutionResult {
  runId: string;
  companyId: string;
  runType: LeaveCreditRunRecord['runType'];
  cycleKey: string;
  targetDate: string;
  status: LeaveCreditRunRecord['status'] | 'skipped_no_policy' | 'skipped_not_effective' | 'locked';
  policyVersionId?: string;
  processedCount: number;
  creditedCount: number;
  skippedCount: number;
  duplicateSkippedCount: number;
  failedEmployeeIds: string[];
  cursorEmpId: string | null;
  cycleCursorDate?: string | null;
  hasMoreCycles?: boolean;
  hasMore: boolean;
}

export async function fetchLeaveCreditRunsApi(): Promise<{
  success: boolean;
  runs: LeaveCreditRunHistoryItem[];
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/approvals/action?op=leave-scheduler', {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  return parseApiResponse(res);
}

export async function triggerLeaveCreditRunApi(payload: {
  targetDate?: string;
  runType?: LeaveCreditRunRecord['runType'];
  runId?: string;
  cursorEmpId?: string | null;
  cycleCursorDate?: string | null;
  retryFailedOnly?: boolean;
}): Promise<{
  success: boolean;
  result: LeaveCreditExecutionResult;
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/approvals/action?op=leave-scheduler', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
  return parseApiResponse(res);
}

export interface LeaveMigrationReadinessCheck {
  key: string;
  label: string;
  passed: boolean;
  detail: string;
}

export interface LeaveMigrationReadinessReport {
  ready: boolean;
  companyId: string;
  expectedEffectiveFrom: string;
  policyVersionId: string | null;
  leaveYearKey: string | null;
  checks: LeaveMigrationReadinessCheck[];
  effectivePolicy: LeavePolicyConfig | null;
}

export interface LeaveMigrationDryRunPlanItem {
  employeeId: string;
  categoryCode: 'CL' | 'SL' | 'EL';
  categoryName: string;
  priorAvailable: number;
  txId: string;
  ledgerEntry: {
    id: string;
    daysDelta: number;
    txType: string;
    reason: string;
  };
}

export interface LeaveMigrationDryRunReport {
  batchId: string;
  companyId: string;
  strategy: 'OPTION_A_CLEAN_CUTOVER';
  effectiveFrom: string;
  leaveYearKey: string;
  totalEmployeesScanned: number;
  items: LeaveMigrationDryRunPlanItem[];
  skippedAlreadyMigratedTxIds: string[];
}

export async function fetchLeaveMigrationStatusApi(expectedEffectiveFrom?: string): Promise<{
  success: boolean;
  readiness: LeaveMigrationReadinessReport;
  runs: import('../types').LeaveMigrationRunManifest[];
}> {
  const token = await getBearerToken();
  const qs = expectedEffectiveFrom
    ? `&expectedEffectiveFrom=${encodeURIComponent(expectedEffectiveFrom)}`
    : '';
  const res = await fetch(`/api/admin/settings?op=leave-migration${qs}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  return parseApiResponse(res);
}

export async function runLeaveMigrationDryRunApi(payload?: {
  expectedEffectiveFrom?: string;
}): Promise<{
  success: boolean;
  readiness: LeaveMigrationReadinessReport;
  manifest: import('../types').LeaveMigrationRunManifest;
  dryRunReport: LeaveMigrationDryRunReport;
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/admin/settings?op=leave-migration', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      action: 'dry_run',
      ...(payload?.expectedEffectiveFrom ? { expectedEffectiveFrom: payload.expectedEffectiveFrom } : {}),
    }),
  });
  return parseApiResponse(res);
}

export async function executeLeaveMigrationCutoverApi(payload: {
  confirmExecute: true;
  expectedEffectiveFrom: string;
  batchId?: string;
  cursorEmpId?: string | null;
}): Promise<{
  success: boolean;
  status: import('../types').LeaveMigrationRunManifest['status'] | 'locked';
  fencedByNewerExecution?: boolean;
  manifest?: import('../types').LeaveMigrationRunManifest;
  error?: string;
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/admin/settings?op=leave-migration', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      action: 'execute_cutover',
      ...payload,
    }),
  });
  return parseApiResponse(res);
}

export async function rollbackLeaveMigrationCutoverApi(payload: {
  confirmRollback: true;
  batchId: string;
  cursorEmpId?: string | null;
}): Promise<{
  success: boolean;
  status: import('../types').LeaveMigrationRunManifest['status'] | 'locked';
  fencedByNewerExecution?: boolean;
  manifest?: import('../types').LeaveMigrationRunManifest;
  error?: string;
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/admin/settings?op=leave-migration', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      action: 'rollback_cutover',
      ...payload,
    }),
  });
  return parseApiResponse(res);
}

export async function fetchLeaveSettlementProposalsApi(params?: {
  limit?: number;
  cursor?: string;
  status?: string;
  periodKey?: string;
  runsLimit?: number;
  runsCursor?: string;
}): Promise<{
  success: boolean;
  proposals: import('../types').LeaveSettlementProposal[];
  hasMore?: boolean;
  nextCursor?: string | null;
  runs?: import('../types').LeaveCreditRunRecord[];
  runsHasMore?: boolean;
  runsNextCursor?: string | null;
}> {
  const token = await getBearerToken();
  const qs = new URLSearchParams({ op: 'leave-settlement' });
  if (params?.limit !== undefined) qs.set('limit', String(params.limit));
  if (params?.cursor) qs.set('cursor', params.cursor);
  if (params?.status) qs.set('status', params.status);
  if (params?.periodKey) qs.set('periodKey', params.periodKey);
  if (params?.runsLimit !== undefined) qs.set('runsLimit', String(params.runsLimit));
  if (params?.runsCursor) qs.set('runsCursor', params.runsCursor);
  const res = await fetch(`/api/approvals/action?${qs.toString()}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  return parseApiResponse(res);
}

export async function initiateLeaveAllocationCycleApi(payload?: {
  targetDate?: string;
  runId?: string;
  cursorEmpId?: string | null;
}): Promise<{
  success: boolean;
  result: {
    runId: string;
    companyId: string;
    targetDate: string;
    status: string;
    policyVersionId?: string;
    processedCount: number;
    draftCreatedCount: number;
    postponedCount: number;
    skippedCount: number;
    failedEmployeeIds: string[];
    cursorEmpId: string | null;
    hasMore: boolean;
  };
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/approvals/action?op=leave-settlement', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      action: 'initiate_cycle_close',
      ...(payload || {}),
    }),
  });
  return parseApiResponse(res);
}

export async function approveLeaveAllocationProposalApi(payload: {
  proposalId: string;
  reviewRemarks?: string;
}): Promise<{
  success: boolean;
  status: string;
  proposal?: import('../types').LeaveSettlementProposal;
  approvedLedgerTxIds?: string[];
  error?: string;
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/approvals/action?op=leave-settlement', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      action: 'approve_proposal',
      ...payload,
    }),
  });
  return parseApiResponse(res);
}

export async function rejectLeaveAllocationProposalApi(payload: {
  proposalId: string;
  reviewRemarks: string;
}): Promise<{
  success: boolean;
  status: string;
  proposal?: import('../types').LeaveSettlementProposal;
  error?: string;
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/approvals/action?op=leave-settlement', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      action: 'reject_proposal',
      ...payload,
    }),
  });
  return parseApiResponse(res);
}

export async function recalculateLeaveAllocationProposalApi(payload: {
  proposalId: string;
}): Promise<{
  success: boolean;
  status: string;
  proposal?: import('../types').LeaveSettlementProposal;
  error?: string;
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/approvals/action?op=leave-settlement', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      action: 'recalculate_proposal',
      ...payload,
    }),
  });
  return parseApiResponse(res);
}

export async function processCarryForwardExpiryApi(payload?: {
  targetDate?: string;
}): Promise<{
  success: boolean;
  status: string;
  targetDate: string;
  expiredCount: number;
  expiredDaysTotal: number;
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/approvals/action?op=leave-settlement', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      action: 'process_carry_forward_expiry',
      ...(payload || {}),
    }),
  });
  return parseApiResponse(res);
}

export interface AttendancePolicyGetResponse {
  companyId: string;
  pointer: AttendancePolicyPointerDoc | null;
  effectiveVersion: AttendancePolicyVersionConfig | null;
  activeVersion: AttendancePolicyVersionConfig | null;
  scheduledFutureVersions: AttendancePolicyVersionConfig[];
  versions: AttendancePolicyVersionConfig[];
  migrationState: AttendanceMigrationStateDoc | null;
}

export interface AttendancePolicyPublishPayload {
  action?: 'publish';
  expectedActiveVersionId?: string | null;
  effectiveFrom?: string;
  changeReason: string;
  confirmRetroactive?: boolean;
  timezone: string;
  attendanceGoLiveDate?: string | null;
  attendanceCycleStartDay?: number;
  allowMultipleShiftsPerDay: boolean;
  maxShiftsPerEmployeePerDay: number;
  defaultShiftId: string;
  shifts: AttendanceShiftDefinition[];
  dayWorkingHourThresholds?: AttendanceShiftWorkingHourThresholds | null;
  weeklyOffDays: number[];
  holidays: CompanyHolidayConfig[];
  absenceProcessingDelayMinutes: number;
  autoCheckout: boolean;
  geofencePolicy: AttendanceGeofencePolicy;
  latePolicy: AttendanceLatePolicy;
  earlyDeparturePolicy: AttendanceEarlyDeparturePolicy;
}

export interface AttendancePolicyPublishResponse {
  success: boolean;
  version: AttendancePolicyVersionConfig;
  pointer: AttendancePolicyPointerDoc;
}

export async function getAttendancePolicyApi(): Promise<AttendancePolicyGetResponse> {
  const token = await getBearerToken();
  const res = await fetch('/api/admin/settings?op=attendance-policy', {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  return parseApiResponse<AttendancePolicyGetResponse>(res);
}

export async function saveAttendancePolicyApi(
  payload: AttendancePolicyPublishPayload
): Promise<AttendancePolicyPublishResponse> {
  const token = await getBearerToken();
  const res = await fetch('/api/admin/settings?op=attendance-policy', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      action: 'publish',
      ...payload,
    }),
  });
  return parseApiResponse<AttendancePolicyPublishResponse>(res);
}

export async function listShiftAssignmentsApi(employeeId?: string): Promise<{
  employeeId: string;
  assignments: any[];
}> {
  const token = await getBearerToken();
  const qs = employeeId ? `&employeeId=${encodeURIComponent(employeeId)}` : '';
  const res = await fetch(`/api/admin/employees?op=shift-assignments${qs}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  return parseApiResponse(res);
}

export async function mutateShiftAssignmentApi(body: {
  action: 'create' | 'update' | 'delete';
  employeeId: string;
  assignmentId?: string;
  shiftId?: string;
  effectiveFrom?: string;
  effectiveTo?: string | null;
  slotOrder?: number;
}): Promise<any> {
  const token = await getBearerToken();
  const res = await fetch('/api/admin/employees?op=shift-assignments', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  return parseApiResponse(res);
}

export async function submitOvertimeApi(body: {
  date: string;
  shiftId?: string;
  reason: string;
}): Promise<{ request: any }> {
  const token = await getBearerToken();
  const res = await fetch('/api/approvals/action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: 'submit_overtime', ...body }),
  });
  return parseApiResponse(res);
}

export async function reviewOvertimeApi(body: {
  requestId: string;
  decision: 'Approved' | 'Rejected';
  remarks?: string;
}): Promise<{ request: any }> {
  const token = await getBearerToken();
  const res = await fetch('/api/approvals/action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: 'review_overtime', ...body }),
  });
  return parseApiResponse(res);
}

// ============================================================================
// AtomSI L5-B Stage 3: Server-Side Leave Queues, Admin Ops & Payroll Exports
// ============================================================================

export async function fetchLeaveQueuesApi(params?: {
  view?: 'pending_cancellations' | 'pending_leaves';
  limit?: number;
  cursor?: string | null;
}): Promise<{
  success: boolean;
  view: 'pending_cancellations' | 'pending_leaves';
  items: import('../types').LeaveRequest[];
  hasMore: boolean;
  nextCursor: string | null;
}> {
  const token = await getBearerToken();
  const qs = new URLSearchParams({ op: 'leave-queues' });
  if (params?.view) qs.set('view', params.view);
  if (params?.limit !== undefined) qs.set('limit', String(params.limit));
  if (params?.cursor) qs.set('cursor', params.cursor);
  const res = await fetch(`/api/approvals/action?${qs.toString()}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  return parseApiResponse(res);
}

export interface AdminLeaveBalanceRow {
  employeeId: string;
  fullName: string;
  department: string;
  designation: string;
  status: string;
  role: string;
  balances: {
    casualLeave: { available: number; total: number; used: number };
    sickLeave: { available: number; total: number; used: number };
    earnedLeave: { available: number; total: number; used: number };
    permissionsRemaining: number;
    permissionsTotal: number;
    unpaidLeaveUsed: number;
    categories: Record<string, any>;
    activePolicyVersionId: string | null;
    leaveYearKey: string | null;
    updatedAt: string | null;
  } | null;
}

export async function fetchAdminLeaveBalancesApi(params?: {
  limit?: number;
  cursor?: string | null;
  search?: string;
  department?: string;
  status?: string;
}): Promise<{
  success: boolean;
  view: 'balances';
  items: AdminLeaveBalanceRow[];
  hasMore: boolean;
  nextCursor: string | null;
}> {
  const token = await getBearerToken();
  const qs = new URLSearchParams({ op: 'leave-admin-ops', view: 'balances' });
  if (params?.limit !== undefined) qs.set('limit', String(params.limit));
  if (params?.cursor) qs.set('cursor', params.cursor);
  if (params?.search) qs.set('search', params.search);
  if (params?.department && params.department !== 'All') qs.set('department', params.department);
  if (params?.status && params.status !== 'All') qs.set('status', params.status);
  const res = await fetch(`/api/admin/settings?${qs.toString()}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  return parseApiResponse(res);
}

export async function fetchAdminLeaveLedgerApi(params?: {
  limit?: number;
  cursor?: string | null;
  employeeId?: string;
  categoryCode?: string;
  txType?: string;
  fromDate?: string;
  toDate?: string;
}): Promise<{
  success: boolean;
  view: 'ledger';
  entries: import('../types').LeaveLedgerEntry[];
  hasMore: boolean;
  nextCursor: string | null;
}> {
  const token = await getBearerToken();
  const qs = new URLSearchParams({ op: 'leave-admin-ops', view: 'ledger' });
  if (params?.limit !== undefined) qs.set('limit', String(params.limit));
  if (params?.cursor) qs.set('cursor', params.cursor);
  if (params?.employeeId) qs.set('employeeId', params.employeeId);
  if (params?.categoryCode) qs.set('categoryCode', params.categoryCode);
  if (params?.txType) qs.set('txType', params.txType);
  if (params?.fromDate) qs.set('fromDate', params.fromDate);
  if (params?.toDate) qs.set('toDate', params.toDate);
  const res = await fetch(`/api/admin/settings?${qs.toString()}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  return parseApiResponse(res);
}

export async function applyManualLeaveAdjustmentApi(payload: {
  employeeId: string;
  categoryCode: string;
  adjustmentType: 'MANUAL_ADJUSTMENT_ADD' | 'MANUAL_ADJUSTMENT_DEDUCT';
  days: number;
  reason: string;
  idempotencyKey: string;
}): Promise<{
  success: boolean;
  idempotentReplay?: boolean;
  entry: import('../types').LeaveLedgerEntry;
  categoryBalance?: any;
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/admin/settings?op=leave-admin-ops', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: 'manual_adjustment', ...payload }),
  });
  return parseApiResponse(res);
}

export async function reverseManualLeaveAdjustmentApi(payload: {
  originalTxId: string;
  reason: string;
  idempotencyKey: string;
}): Promise<{
  success: boolean;
  idempotentReplay?: boolean;
  entry: import('../types').LeaveLedgerEntry;
  categoryBalance?: any;
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/admin/settings?op=leave-admin-ops', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: 'reverse_manual_adjustment', ...payload }),
  });
  return parseApiResponse(res);
}

export async function fetchPayrollExportBatchesApi(params?: {
  limit?: number;
  cursor?: string | null;
  exportType?: import('../types').PayrollExportType;
}): Promise<{
  success: boolean;
  batches: Array<Omit<import('../types').PayrollExportBatchRecord, 'rows'>>;
  hasMore: boolean;
  nextCursor: string | null;
}> {
  const token = await getBearerToken();
  const qs = new URLSearchParams({ op: 'payroll-export' });
  if (params?.limit !== undefined) qs.set('limit', String(params.limit));
  if (params?.cursor) qs.set('cursor', params.cursor);
  if (params?.exportType) qs.set('exportType', params.exportType);
  const res = await fetch(`/api/admin/settings?${qs.toString()}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  return parseApiResponse(res);
}

export async function fetchPayrollExportBatchDetailApi(batchId: string): Promise<{
  success: boolean;
  idempotentRedownload: boolean;
  batch: import('../types').PayrollExportBatchRecord;
  rows: Array<Record<string, any>>;
  csv: string;
}> {
  const token = await getBearerToken();
  const qs = new URLSearchParams({ op: 'payroll-export', batchId });
  const res = await fetch(`/api/admin/settings?${qs.toString()}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  return parseApiResponse(res);
}

export async function createPayrollExportBatchApi(payload: {
  exportType: import('../types').PayrollExportType;
  payrollPeriod: string;
  periodKey?: string;
  monthKey?: string;
  idempotencyKey: string;
}): Promise<{
  success: boolean;
  idempotentReplay?: boolean;
  batch: import('../types').PayrollExportBatchRecord;
  rows: Array<Record<string, any>>;
  csv: string;
}> {
  const token = await getBearerToken();
  const res = await fetch('/api/admin/settings?op=payroll-export', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: 'create_export_batch', ...payload }),
  });
  return parseApiResponse(res);
}
