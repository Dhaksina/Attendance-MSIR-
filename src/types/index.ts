export type UserRole = 'employee' | 'admin' | 'manager' | 'super_admin';

export interface UserProfile {
  id: string;
  companyId: string;
  authUid?: string;
  name: string;
  employeeId: string;
  designation: string;
  department: string;
  status: 'Active' | 'On Probation' | 'Notice Period' | 'Inactive';
  email: string;
  phone: string;
  manager: string;
  managerEmployeeId?: string | null;
  joiningDate: string;
  relievingDate?: string | null;
  avatarUrl: string;
  role: UserRole;
  shift: string;
  workLocation: string;
  geofenceEnabled?: boolean;
  fieldWorkAuthorized?: boolean;
  allowedLocationModes?: LocationType[];
  shiftAssignmentRevision?: number;
  assignedGeofence?: string;
  grossSalary?: number;
  grossSalaryPaise?: number | null;
  moneyPrecisionVersion?: number;
  isManager?: boolean;
  mustChangePassword?: boolean;
  forcePasswordChange?: boolean;
}

export type LocationType = 'Office' | 'Client On-Site' | 'Field Work' | 'Work From Home';

export interface CheckInLocation {
  latitude: number;
  longitude: number;
  accuracy?: number; // meters
  address: string;
  city?: string;
  locationType: LocationType;
  siteName?: string;
  notes?: string;
  source: 'GPS (High Accuracy)' | 'Browser Geolocation' | 'Office Geofence' | 'Manual Pinpoint' | 'Network IP';
  timestamp: string;
  mapsUrl: string;
  isWithinGeofence?: boolean;
  geofenceDistance?: number;
  permittedRadius?: number;
}

export type CheckOutLocation = CheckInLocation;

export type AttendanceStatus =
  | 'Present'
  | 'Incomplete'
  | 'Absent'
  | 'Late'
  | 'Leave'
  | 'Half Day'
  | 'Half Day Leave'
  | 'Holiday'
  | 'Weekend'
  | 'Weekly Off – Pending Approval'
  | 'Weekly Off – Approved'
  | 'Weekly Off – Rejected'
  | 'Upcoming';

export interface AttendanceBreakEvent {
  breakId: string; // BRK_${seq}
  seq: number;
  breakOutAtMs: number;
  breakOutTime: string;
  breakInAtMs: number | null;
  breakInTime: string | null;
  durationMinutes: number;
  isPaid: boolean;
  startLocation?: CheckInLocation | null;
  endLocation?: CheckInLocation | null;
}

export type OvertimeApprovalStatus = 'None' | 'Pending' | 'Approved' | 'Rejected';

export interface OvertimeRequestDoc {
  id: string;
  companyId: string;
  employeeId: string;
  employeeName: string;
  managerEmployeeId?: string | null;
  date: string; // YYYY-MM-DD
  shiftId?: string | null;
  attendanceDocId: string;
  calculatedOvertimeMinutes: number;
  requestedOvertimeMinutes: number;
  approvedOvertimeMinutes: number;
  netWorkedMinutes: number;
  reason: string;
  status: 'Pending' | 'Approved' | 'Rejected';
  appliedDate: string;
  reviewedBy?: string;
  reviewedByEmployeeId?: string;
  reviewedAt?: string;
  remarks?: string;
  payrollExportBatchId?: string | null;
  exportedAt?: string | null;
  exportedBy?: string | null;
  createdAt: string;
  updatedAt?: string;
}

export interface DailyAttendanceRecord {
  id: string;
  employeeId?: string;
  employeeName?: string;
  date: string; // YYYY-MM-DD
  dayName: string;
  checkIn: string | null; // e.g. "09:15 AM"
  checkOut: string | null; // e.g. "06:20 PM"
  checkInTimestampMs?: number | null;
  checkOutTimestampMs?: number | null;
  workingHours: string; // e.g. "8h 35m" or "-"
  workingMinutes: number;
  grossWorkedMinutes?: number;
  deductedBreakMinutes?: number;
  netWorkedMinutes?: number;
  breakDuration: string; // e.g. "45m"
  nextBreakSeq?: number;
  breaks?: AttendanceBreakEvent[];
  activeBreakId?: string | null;
  totalBreakMinutes?: number;
  shiftId?: string;
  shiftStartUtcMs?: number;
  shiftEndUtcMs?: number;
  timezone?: string;
  isOvernight?: boolean;
  overtimeMinutes?: number;
  overtimeStatus?: OvertimeApprovalStatus;
  approvedOvertimeMinutes?: number;
  payableDays?: number;
  lossOfPayDays?: number;
  isIncomplete?: boolean;
  recordKind?: 'single_shift' | 'shift' | 'multi_shift_rollup';
  sourceShiftDocIds?: string[];
  status: AttendanceStatus;
  note?: string;
  location?: string;
  locationData?: CheckInLocation;
  mapsUrl?: string;
  checkOutLocation?: string;
  checkOutLocationData?: CheckInLocation;
  checkOutMapsUrl?: string;
}

export interface WorkingTimelineItem {
  id: string;
  time: string;
  title: string;
  description: string;
  type: 'check-in' | 'break-start' | 'break-end' | 'check-out' | 'meeting';
  completed: boolean;
  location?: string;
  mapsUrl?: string;
}

export interface LeaveCancellationRequest {
  id: string;
  seq: number;
  mode: 'full' | 'half_day' | 'partial';
  requestedDates: string[];
  requestedDays: number;
  reason: string;
  requestedBy: string;
  requestedAt: string;
  status: 'Pending' | 'Approved' | 'Rejected';
  reviewedBy?: string;
  reviewedAt?: string;
  remarks?: string;
  ledgerTxId?: string;
}

export interface LeaveRequest {
  id: string;
  employeeId?: string;
  employeeName?: string;
  department?: string;
  avatarUrl?: string;
  category?: 'Leave' | 'Permission';
  categoryCode?: string;
  isPaid?: boolean;
  policyVersionId?: string;
  leaveYearKey?: string;
  leaveType:
  | 'Casual Leave'
  | 'Sick Leave'
  | 'Earned Leave'
  | 'Half Day Leave'
  | 'Unpaid Leave (LOP)'
  | 'Compensatory Off'
  | 'Maternity/Paternity'
  | 'Official Permission (1-2 Hours)'
  | string;
  fromDate: string;
  toDate: string;
  permissionTime?: string;
  days: number;
  reason: string;
  attachmentName?: string;
  attachmentPath?: string;
  attachmentContentType?: string;
  attachmentSizeBytes?: number;
  status: 'Pending' | 'Approved' | 'Rejected' | 'Reversed';
  cancellationStatus?: 'Pending' | 'Approved' | 'Rejected';
  cancellationRequest?: LeaveCancellationRequest;
  originalFromDate?: string;
  originalToDate?: string;
  originalDays?: number;
  reversedDays?: number;
  reversedDates?: string[];
  approvedDates?: string[];
  reversalHistory?: LeaveCancellationRequest[];
  appliedDate: string;
  reviewedBy?: string;
  reviewedAt?: string;
  adminRemarks?: string;
}

export interface LeaveBalance {
  type: string;
  categoryCode?: string;
  available: number;
  total: number;
  used: number;
  pendingReserved?: number;
  color: string;
}

export interface LeaveCategoryBalance {
  available: number;
  total: number;
  used: number;
}

export interface LeaveCategoryEntitlementBalance {
  categoryCode: string;
  categoryName: string;
  annualEntitlement: number;
  creditedTotal: number;
  earnedToDate: number;
  advancedUnearned: number;
  used: number;
  pendingReserved: number;
  settlementReserved: number;
  allocationReserved?: number;
  suspended: number;
  carriedForwardIn: number;
  carriedForwardOut: number;
  expired: number;
  settledDays: number;
  available: number;
  lopDays: number;
  fractionalCarryRemainder: number;
  activePolicyVersionId?: string;
  leaveYearKey?: string;
  creditedCycles?: Record<string, boolean>;
}

export interface EmployeeLeaveBalanceBreakdown {
  casualLeave: LeaveCategoryBalance;
  sickLeave: LeaveCategoryBalance;
  earnedLeave: LeaveCategoryBalance;
  permissionsRemaining: number;
  permissionsTotal: number;
  categories?: Record<string, LeaveCategoryEntitlementBalance>;
  activePolicyVersionId?: string;
  leaveYearKey?: string;
}

export type LeaveYearType = 'jan_dec' | 'apr_mar' | 'custom';
export type LeaveCreditFrequency = 'monthly' | 'quarterly' | 'half_yearly' | 'yearly' | 'manual';
export type LeaveAllocationFrequency = 'quarterly' | 'half_yearly' | 'annual';
export type LeaveCreditTiming = 'cycle_start' | 'cycle_end';
export type LeaveAllocationTreatment = 'carry_forward' | 'settlement' | 'expiry';

export interface LeaveCategoryPolicyConfig {
  code: string;
  name: string;
  enabled: boolean;
  isPaid: boolean;
  annualEntitlement: number;
  creditFrequency: LeaveCreditFrequency;
  creditTiming: LeaveCreditTiming;
  allocationFrequency: LeaveAllocationFrequency;
  applyProbation: boolean;
  applyJoiningProration: boolean;
  allowHalfDay: boolean;
  allowBackdated: boolean;
  requiresApproval: boolean;
  carryForwardEnabled: boolean;
  maxCarryForwardDays: number;
  carryForwardExpiryDays: number | null;
  maxCarryForwardHops: number;
  excessExpires: boolean;
  encashable: boolean;
  allocationPriority: LeaveAllocationTreatment[];
  maxBalance?: number | null;
}

export interface LeaveProbationPolicyConfig {
  enabled: boolean;
  durationMonths: number;
  blockPaidLeaveDuringProbation: boolean;
  roundingUnit: 0.5;
  roundingMode: 'half_up';
}

export interface LeaveResignationPolicyConfig {
  settlementEnabled: boolean;
  excludeUnearnedAdvanceFromSettlement: boolean;
  flagExcessUsedForPayrollReview: boolean;
  requireAdminApproval: boolean;
}

export interface LeavePolicyConfig {
  companyId: string;
  activeVersionId: string;
  effectiveFrom: string; // YYYY-MM-DD
  upcomingVersionId?: string | null;
  upcomingEffectiveFrom?: string | null;
  leaveYearType: LeaveYearType;
  leaveYearStartMonth: number; // 1..12
  leaveYearStartDay: number; // 1..31
  sandwichLeaveEnabled: boolean;
  probationPolicy: LeaveProbationPolicyConfig;
  resignationPolicy: LeaveResignationPolicyConfig;
  categories: LeaveCategoryPolicyConfig[];
  updatedAt?: string;
  updatedBy?: string;
}

export interface LeavePolicyVersionSnapshot {
  versionId: string;
  companyId: string;
  effectiveFrom: string;
  changeReason?: string;
  policy: LeavePolicyConfig;
  createdAt: string;
  createdBy: string;
}

export type LeaveLedgerTxType =
  | 'OPENING_BALANCE'
  | 'AUTO_CREDIT'
  | 'PROBATION_PRORATED_CREDIT'
  | 'JOINING_PRORATED_CREDIT'
  | 'MANUAL_ADJUSTMENT_ADD'
  | 'MANUAL_ADJUSTMENT_DEDUCT'
  | 'LEAVE_RESERVATION'
  | 'RESERVATION_RELEASE'
  | 'LEAVE_USAGE'
  | 'LEAVE_REVERSAL'
  | 'LOP_CLASSIFICATION'
  | 'CANCELLATION_REVERSAL'
  | 'CARRY_FORWARD_OUT'
  | 'CARRY_FORWARD_IN'
  | 'EXPIRY'
  | 'SETTLEMENT_RESERVATION'
  | 'SETTLEMENT_RESERVATION_RELEASE'
  | 'ALLOCATION_RESERVATION'
  | 'ALLOCATION_RESERVATION_RELEASE'
  | 'APPROVED_SETTLEMENT'
  | 'SETTLEMENT_REVERSAL'
  | 'CATEGORY_SUSPENSION'
  | 'CATEGORY_RESTORATION'
  | 'CUTOVER_LAPSE'
  | 'ROLLBACK_CREDIT'
  | 'ROLLBACK_DEBIT';

export interface LeaveLedgerEntry {
  id: string;
  companyId: string;
  employeeId: string;
  categoryCode: string;
  leaveYearKey: string;
  periodKey: string;
  txType: LeaveLedgerTxType;
  daysDelta: number;
  reservedDelta?: number;
  settlementReservedDelta?: number;
  allocationReservedDelta?: number;
  lopDelta?: number;
  earnedDelta?: number;
  advancedDelta?: number;
  suspendedDelta?: number;
  transferId?: string;
  originPeriodKey?: string;
  expiryDate?: string | null;
  reversesTxId?: string;
  batchId?: string;
  policyVersionId: string;
  referenceId?: string;
  reason?: string;
  actorId: string;
  createdAt: string;
}

export interface LeaveCreditRunRecord {
  id: string;
  companyId: string;
  runType: 'SCHEDULED_CREDIT' | 'PROBATION_CATCHUP' | 'JOINING_PRORATED' | 'CARRY_FORWARD' | 'SETTLEMENT_PROPOSAL';
  cycleKey: string;
  targetDate?: string;
  status: 'running' | 'paused_for_continuation' | 'completed' | 'partial_failure';
  cursorEmpId?: string | null;
  processedCount: number;
  draftCreatedCount?: number;
  postponedCount?: number;
  skippedCount?: number;
  failedEmployeeIds: string[];
  startedAt: string;
  updatedAt?: string;
  completedAt?: string;
}

export interface LeaveSettlementProposal {
  id: string;
  companyId: string;
  employeeId: string;
  employeeName: string;
  managerEmployeeId?: string | null;
  categoryCode: string;
  categoryName: string;
  leaveYearKey: string;
  periodKey: string;
  periodStart: string;
  periodEnd: string;
  unusedDays: number;
  payableDays: number;
  carryForwardDays?: number;
  expiredDays?: number;
  allocationReservedDays?: number;
  settlementReservedDays?: number;
  revision?: number;
  approvedLedgerTxIds?: string[];
  calculationSnapshot?: Record<string, unknown>;
  processingDate: string;
  status: 'Postponed_PendingLeave' | 'Pending_Admin' | 'Approved' | 'Rejected' | 'Reversed';
  policyVersionId: string;
  payrollExportBatchId?: string | null;
  exportedAt?: string | null;
  exportedBy?: string | null;
  adjustmentParentId?: string;
  reviewedBy?: string;
  reviewedAt?: string;
  reviewRemarks?: string;
  createdAt: string;
  updatedAt: string;
}

export interface LeaveMigrationRunManifest {
  id: string;
  companyId: string;
  strategy: 'OPTION_A_CLEAN_CUTOVER' | 'OPTION_B_OPENING_BALANCE';
  effectiveFrom: string;
  status:
  | 'DryRun'
  | 'Running'
  | 'Paused'
  | 'Completed'
  | 'RollingBack'
  | 'RolledBack'
  | 'Blocked_NeedsReconciliation'
  | 'Partial';
  policyVersionId?: string;
  leaveYearKey?: string;
  cursorEmpId?: string | null;
  processedCount?: number;
  totalEmployees?: number;
  hasMore?: boolean;
  txIds: string[];
  rollbackTxIds: string[];
  blockedEmployeeIds: string[];
  failedEmployeeIds?: string[];
  skippedAlreadyMigratedTxIds?: string[];
  blockedReasons?: Record<string, string[]>;
  affectedEmployees: Array<{
    employeeId: string;
    categoryCode: string;
    priorAvailable: number;
    txId: string;
  }>;
  createdBy: string;
  createdAt: string;
  updatedAt?: string;
  completedAt?: string;
  rolledBackAt?: string;
  rolledBackBy?: string;
}

export interface TaskItem {
  id: string;
  title: string;
  description: string;
  priority: 'High' | 'Medium' | 'Low';
  dueDate: string;
  category: 'Today' | 'Upcoming' | 'Completed';
  status: 'In Progress' | 'Pending Review' | 'Completed';
  assignee: string;
}

export type NotificationCategory = 'attendance' | 'leave' | 'claims' | 'billing' | 'system';

export interface PersistentNotification {
  id: string;
  recipientUid: string;
  companyId: string;
  eventType: string;
  category: NotificationCategory;
  title: string;
  message: string;
  entityType: string | null;
  entityId: string | null;
  actionUrl: string | null;
  read: boolean;
  readAt: string | null;
  createdAt: string;
  idempotencyKey: string;
  priority: 'normal' | 'important';
}

export interface NotificationItem {
  id: string;
  title: string;
  message: string;
  time: string;
  type: 'attendance' | 'leave' | 'task' | 'system' | 'reminder';
  read: boolean;
  priority?: 'normal' | 'important';
}

export interface EmployeeDirectoryItem {
  id: string;
  companyId?: string;
  authUid?: string;
  role?: UserRole;
  employeeId: string;
  fullName: string;
  email: string;
  phone: string;
  department: string;
  designation: string;
  joiningDate: string;
  relievingDate?: string | null;
  manager: string;
  managerEmployeeId?: string | null;
  shift?: string;
  status: 'Active' | 'On Probation' | 'Inactive';
  avatarUrl: string;
  todayDate?: string;
  todayStatus: AttendanceStatus;
  todayCheckIn?: string;
  todayCheckOut?: string;
  todayLocation?: string;
  todayLocationType?: LocationType;
  todayCoordinates?: { lat: number; lng: number };
  todayMapsUrl?: string;
  todayCheckOutLocation?: string;
  todayCheckOutCoordinates?: { lat: number; lng: number };
  todayCheckOutMapsUrl?: string;
  todayCheckOutLocationType?: LocationType;
  todayCheckOutLocationData?: CheckInLocation;
  isWithinGeofence?: boolean;
  geofenceDistance?: number;
  geofenceEnabled?: boolean;
  fieldWorkAuthorized?: boolean;
  allowedLocationModes?: LocationType[];
  shiftAssignmentRevision?: number;
  assignedGeofence?: string;
  grossSalary?: number;
  grossSalaryPaise?: number | null;
  moneyPrecisionVersion?: number;
  isManager?: boolean;
  mustChangePassword?: boolean;
  forcePasswordChange?: boolean;
}

export interface CompanyHolidayConfig {
  date: string; // YYYY-MM-DD
  name: string;
  type: 'National' | 'Regional' | 'Company';
}

export interface CompanyAttendanceSettings {
  shiftStart: string;
  shiftEnd: string;
  gracePeriodMinutes: number;
  graceCutoffMinutes?: number;
  geofenceRadiusMeters: number;
  autoCheckout: boolean;
  weeklyOffDays: number[]; // 0=Sun..6=Sat
  holidays: CompanyHolidayConfig[];
  updatedAt?: string;
  updatedBy?: string;
}

export type AttendanceBreakMode = 'none' | 'auto_deduct' | 'punch_tracked';
export type AttendanceEarlyDepartureMode = 'flag_only' | 'half_day';

export interface AttendanceShiftWorkingHourThresholds {
  enabled: boolean;
  fullDayMinMinutes: number;
  halfDayMinMinutes: number;
}

export interface AttendanceShiftBreakPolicy {
  mode: AttendanceBreakMode;
  unpaidBreakMinutes: number;
  minShiftMinutesForBreak: number;
  maxBreaksPerShift: number | null;
  requireLocationOnBreak: boolean;
}

export interface AttendanceShiftOvertimePolicy {
  enabled: boolean;
  minOvertimeMinutes: number;
  roundingMinutes: number;
  maxDailyOvertimeMinutes: number | null;
  requiresApproval: boolean;
}

export interface AttendanceShiftDefinition {
  shiftId: string;
  code: string;
  name: string;
  startTime: string; // HH:mm
  endTime: string; // HH:mm
  isOvernight: boolean;
  maxShiftDurationMinutes: number; // <= 960 (16h hard cap)
  gracePeriodMinutes: number; // 0..180
  workingHourThresholds: AttendanceShiftWorkingHourThresholds;
  breakPolicy: AttendanceShiftBreakPolicy;
  overtimePolicy: AttendanceShiftOvertimePolicy;
  allowedLocationModesOverride?: LocationType[] | null;
}

export interface AttendanceGeofencePolicy {
  officeLatitude?: number | null;
  officeLongitude?: number | null;
  officeAddress?: string | null;
  geofenceRadiusMeters: number;
  maxGpsAccuracyMeters: number;
  enforceOfficeGeofence: boolean;
  allowRestrictedFieldWork: boolean;
  defaultAllowedLocationModes: LocationType[];
}

export interface AttendanceLatePolicy {
  countTowardsReporting: boolean;
}

export interface AttendanceEarlyDeparturePolicy {
  enabled: boolean;
  mode: AttendanceEarlyDepartureMode;
  toleranceMinutes: number;
}

export interface AttendancePolicyVersionConfig {
  companyId: string;
  versionId: string; // APV_${effectiveFrom}_${seq}
  sequenceNumber: number;
  effectiveFrom: string; // YYYY-MM-DD
  changeReason: string;
  timezone: string; // IANA timezone
  attendanceGoLiveDate: string | null;
  attendanceCycleStartDay: number; // 1..31
  allowMultipleShiftsPerDay: boolean;
  maxShiftsPerEmployeePerDay: number; // 1..3
  defaultShiftId: string;
  shifts: AttendanceShiftDefinition[];
  dayWorkingHourThresholds?: AttendanceShiftWorkingHourThresholds | null;
  weeklyOffDays: number[]; // 0..6
  holidays: CompanyHolidayConfig[];
  absenceProcessingDelayMinutes: number; // 0..240
  autoCheckout: boolean;
  geofencePolicy: AttendanceGeofencePolicy;
  latePolicy: AttendanceLatePolicy;
  earlyDeparturePolicy: AttendanceEarlyDeparturePolicy;
  isRetroactive: boolean;
  retroactiveConfirmed: boolean;
  createdAt: string;
  createdBy: string;
}

export interface AttendancePolicyPointerDoc {
  companyId: string;
  activeVersionId: string;
  effectiveFrom: string;
  updatedAt: string;
  updatedBy: string;
}

export interface AttendancePolicyDateCounterDoc {
  effectiveFrom: string;
  lastSeq: number;
  updatedAt: string;
  updatedBy: string;
}

export interface AttendanceMigrationStateDoc {
  companyId: string;
  status: 'NotStarted' | 'InProgress' | 'Completed' | 'RolledBack';
  lastEmployeeCursorId: string | null;
  employeesProcessed: number;
  assignmentsBackfilled: number;
  shiftAssignmentBackfillCompleted: boolean;
  msirMigrated?: boolean;
  msirSeededVersionId?: string | null;
  msirPreviousPointer?: AttendancePolicyPointerDoc | null;
  verifiedAt: string | null;
  updatedAt: string;
  updatedBy: string;
}

export interface EmployeeShiftAssignmentDoc {
  assignmentId: string;
  companyId: string;
  employeeId: string;
  shiftId: string;
  effectiveFrom: string; // YYYY-MM-DD
  effectiveTo: string | null; // YYYY-MM-DD | null
  effectiveToSortKey: string; // effectiveTo ?? '9999-12-31'
  slotOrder: number; // 1..3
  createdAt: string;
  createdBy: string;
}

export interface CompOffCredit {
  id: string; // COMP_EARN_{employeeId}_{YYYY-MM-DD}
  companyId: string;
  employeeId: string;
  employeeName: string;
  managerEmployeeId?: string | null;
  earnedDate: string; // YYYY-MM-DD (Configured Weekly Off)
  dayName?: string;
  weeklyOffDay?: number;
  attendanceId: string;
  status: 'Available' | 'Used' | 'Paid' | 'Expired' | 'Rejected';
  awardedDate?: string; // YYYY-MM-DD
  awardedAt?: string;
  usedLeaveRequestId?: string;
  usedDate?: string;
  usedAt?: string;
  payoutId?: string;
  payoutMonthKey?: string;
  paidAmount?: number;
  paidAmountPaise?: number;
  paidAt?: string;
  expiredAt?: string;
  legacyPolicyFlag?: boolean;
  moneyPrecisionVersion?: number;
  approvedBy: string;
  rejectedBy?: string;
  rejectionReason?: string;
  rejectedAt?: string;
  createdAt: string;
}

export interface CompOffPayout {
  id: string; // COMP_PAY_{YYYY-MM}_{employeeId}
  companyId: string;
  employeeId: string;
  employeeName: string;
  managerEmployeeId?: string | null;
  monthKey: string; // YYYY-MM
  grossSalary: number;
  grossSalaryPaise?: number;
  perDayRate: number;
  perDayRatePaise?: number;
  creditsPaidCount: number;
  creditIds: string[];
  totalPayoutAmount: number;
  totalPayoutPaise?: number;
  perCreditPaiseList?: number[];
  moneyPrecisionVersion?: number;
  remarks?: string;
  generatedBy: string;
  generatedAt: string;
  status?: 'Active' | 'Reversed';
  reversedAt?: string;
  reversedBy?: string;
  reversalReason?: string;
  payrollExportBatchId?: string | null;
  exportedAt?: string | null;
  exportedBy?: string | null;
}

export type PayrollExportType = 'leave_encashment' | 'comp_off_payout' | 'overtime_payout';

export interface PayrollExportBatchRecord {
  batchId: string;
  companyId: string;
  exportType: PayrollExportType;
  payrollPeriod: string;
  periodKeyFilter?: string | null;
  monthKeyFilter?: string | null;
  status: 'Generated' | 'Reconciled' | 'Superseded';
  recordCount: number;
  sourceIds: string[];
  totalPayableDays?: number;
  totalPayoutPaise?: number;
  totalPayoutRupees?: string;
  totalApprovedOvertimeMinutes?: number;
  totalApprovedOvertimeHours?: string;
  exportedAt: string;
  exportedBy: string;
  exportedByEmployeeId: string;
  idempotencyKey: string;
  rows?: Array<Record<string, any>>;
}

export interface ReportFilter {
  type: 'Daily Attendance' | 'Monthly Attendance' | 'Employee Attendance' | 'Department Attendance' | 'Leave Report' | 'Late Attendance Report';
  startDate: string;
  endDate: string;
  department: string;
  employeeId: string;
  status: string;
}

export interface RegularizationRequest {
  id: string;
  employeeId: string;
  employeeName: string;
  department: string;
  avatarUrl: string;
  date: string; // YYYY-MM-DD
  shiftId?: string;
  punchType: 'Missed Check In' | 'Missed Check Out' | 'Both (Full Day)' | 'Late Arrival Regularization';
  requestedCheckIn: string; // e.g. "09:15 AM"
  requestedCheckOut: string; // e.g. "06:15 PM"
  reason: string;
  category: 'Biometric Device Glitch' | 'On-Duty Client Visit' | 'Forgot Punch' | 'Network Outage' | 'Official Travel' | 'Late Traffic / Transit Delay';
  status: 'Pending' | 'Approved' | 'Rejected';
  appliedDate: string;
  adminRemarks?: string;
  reviewedBy?: string;
  reviewedAt?: string;
}

export type PageId =
  | 'dashboard'
  | 'attendance'
  | 'attendance-history'
  | 'leave'
  | 'profile'
  | 'notifications'
  | 'admin-dashboard'
  | 'admin-approvals'
  | 'employee-management'
  | 'manager-dashboard'
  | 'manager-approvals'
  | 'manager-team'
  | 'monthly-reports'
  | 'reports'
  | 'settings'
  | 'claims'
  | 'manager-claims'
  | 'admin-claims'
  | 'claims-settings'
  | 'super-admin-dashboard';


