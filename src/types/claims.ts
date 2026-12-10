export type CompanyPackageType = 'HRMS Standard' | 'HRMS + Claims';

export interface CompanyEntitlement {
  companyId: string;
  companyName: string;
  packageType: CompanyPackageType;
  claimsEnabled: boolean;
  updatedAt: string;
  updatedBy: string;
}

export type ExpenseCategoryKey =
  | 'public_transport'
  | 'cab_taxi'
  | 'own_bike'
  | 'lodge_hotel'
  | 'site_allowance'
  | 'meals'
  | 'parking'
  | 'tolls'
  | 'other_approved';

export type TravelScope = 'Local' | 'Outstation';

export type PaymentSource = 'personal' | 'advance';

export interface ExpenseCategoryConfig {
  key: ExpenseCategoryKey;
  label: string;
  enabled: boolean;
  requiresReceipt: boolean;
  hasCap: boolean;
  localCap: number | null; // INR per unit/day/entry; null = no fixed cap (actuals)
  outstationCap: number | null;
  capByDesignation: boolean;
  notes?: string;
}

export interface DesignationCapConfig {
  designation: string;
  mealLocalDailyCap: number;
  mealOutstationDailyCap: number;
  lodgeLocalDailyCap: number;
  lodgeOutstationDailyCap: number;
}

export interface EmployeeSiteAllowanceConfig {
  employeeId: string;
  enabled: boolean;
  dailyRate: number; // Same daily rate applies to local & outstation visits
  updatedAt?: string;
  updatedBy?: string;
}

export interface LateSubmissionException {
  id: string;
  employeeId: string;
  employeeName: string;
  claimMonth: string; // YYYY-MM
  extendedUntilDate: string; // YYYY-MM-DD
  reason: string;
  authorizedBy: string;
  authorizedAt: string;
}

export interface CompanyClaimsSettings {
  companyId: string;
  ownBikeRatePerKm: number; // Default 4.50 INR/km
  mealReceiptRequiredAbove: number; // Default 350 INR combined per day
  submissionDeadlineDay: number; // Default 3 (3rd of following month)
  allowLateSubmissionsWithException: boolean;
  advanceSettlementMaxDays: number; // Configurable up to 30 days
  allowAdvanceWhenUnsettledExists: boolean;
  categories: ExpenseCategoryConfig[];
  designationCaps: DesignationCapConfig[];
  employeeSiteAllowance: Record<string, EmployeeSiteAllowanceConfig>;
  lateSubmissionExceptions: LateSubmissionException[];
  updatedAt: string;
  updatedBy: string;
}

export type ClaimStatus =
  | 'Draft'
  | 'Submitted'
  | 'Returned'
  | 'Manager Approved'
  | 'Pending Admin Review'
  | 'Partially Approved'
  | 'Approved'
  | 'Awaiting Payment'
  | 'Partially Paid'
  | 'Paid'
  | 'Rejected';

export interface ReceiptAttachment {
  id: string;
  fileName: string;
  fileType: string;
  fileSizeBytes: number;
  storagePath: string;
  downloadUrl: string;
  uploadedAt: string;
  uploadedBy: string;
}

export interface ExpenseEntry {
  id: string;
  date: string; // YYYY-MM-DD
  category: ExpenseCategoryKey;
  travelScope: TravelScope;
  description: string;
  kilometres?: number; // For own_bike only
  ratePerKm?: number;
  stayCheckInDate?: string; // Mandatory for lodge_hotel
  stayCheckOutDate?: string; // Mandatory for lodge_hotel
  claimedAmount: number;
  approvedAmount?: number;
  adminReductionReason?: string;
  paymentSource: PaymentSource;
  advanceId?: string;
  receipts: ReceiptAttachment[];
  isAboveCap: boolean;
  capLimitApplied?: number;
  excessAmount: number;
  excessJustification?: string;
  status: 'Active' | 'Approved' | 'Partially Approved' | 'Rejected';
}

export interface SiteVisit {
  id: string;
  customerName: string;
  siteLocation: string;
  travelScope: TravelScope;
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  advanceId?: string;
  purpose?: string;
  expenses: ExpenseEntry[];
}

export interface SiteAllowanceLineItem {
  id: string;
  claimMonth: string; // YYYY-MM
  eligiblePresentDays: number;
  eligibleDates: string[];
  excludedHalfDaysCount: number;
  dailyRate: number;
  generatedAmount: number;
  approvedAmount: number;
  status: 'Generated' | 'Edited' | 'Approved' | 'Rejected';
  adminRemarks?: string;
  generatedAt: string;
}

export interface ClaimDecision {
  decision: 'Approved' | 'Partially Approved' | 'Rejected' | 'Returned';
  actorId: string;
  actorName: string;
  actorRole: 'manager' | 'admin';
  comments: string;
  reductionReason?: string;
  decidedAt: string;
}

export interface MonthlyClaim {
  id: string; // Deterministic: `${companyId}_${employeeId}_${YYYY}-${MM}`
  companyId: string;
  employeeId: string;
  employeeName: string;
  department: string;
  designation: string;
  managerName?: string;
  managerEmployeeId?: string;
  claimYear: number;
  claimMonth: number; // 1-12
  claimMonthKey: string; // YYYY-MM
  status: ClaimStatus;
  currentVersion: number;
  visits: SiteVisit[];
  siteAllowance?: SiteAllowanceLineItem | null;
  totalClaimed: number;
  personalClaimed: number;
  advanceClaimed: number;
  totalApproved: number;
  totalPaid: number;
  outstandingPayable: number;
  hasExcessClaims: boolean;
  isLateSubmission: boolean;
  lateExceptionId?: string;
  managerDecision?: ClaimDecision | null;
  adminDecision?: ClaimDecision | null;
  submittedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ClaimRevision {
  version: number;
  claimId: string;
  companyId: string;
  snapshot: MonthlyClaim;
  actionType: 'Submitted' | 'Resubmitted' | 'Admin Edit' | 'Manager Decision' | 'Admin Decision';
  actorId: string;
  actorName: string;
  actorRole: 'employee' | 'manager' | 'admin';
  comments?: string;
  createdAt: string;
}

export interface ClaimAuditLog {
  id: string;
  companyId: string;
  claimId?: string;
  advanceId?: string;
  paymentId?: string;
  actorId: string;
  actorName: string;
  actorRole: 'employee' | 'manager' | 'admin';
  action: string;
  previousValue?: string;
  updatedValue?: string;
  comments?: string;
  timestamp: string;
}

export interface AdvanceAdjustmentEntry {
  id: string;
  date: string;
  claimId?: string;
  visitId?: string;
  customerName?: string;
  siteLocation?: string;
  category: ExpenseCategoryKey;
  amount: number;
  description: string;
}

export interface CashReturnEntry {
  id: string;
  amount: number;
  returnedDate: string;
  mode: 'Cash' | 'Bank Transfer' | 'UPI';
  referenceNo?: string;
  remarks?: string;
  recordedBy: string;
  recordedAt: string;
}

export interface SiteAdvance {
  id: string;
  companyId: string;
  employeeId: string;
  employeeName: string;
  department: string;
  customerName: string;
  siteLocation: string;
  issuedAmount: number;
  issuedDate: string; // YYYY-MM-DD
  settlementDueDate: string; // <= 30 days from issuedDate
  settlementPeriodDays: number;
  issuedBy: string;
  unsettledExceptionFlag: boolean;
  unsettledExceptionReason?: string;
  expensesAdjustedAmount: number;
  cashReturnedAmount: number;
  excessReimbursedAmount: number;
  outstandingBalance: number;
  settlementStatus: 'Active' | 'Partially Settled' | 'Settled' | 'Closed';
  adjustments: AdvanceAdjustmentEntry[];
  cashReturns: CashReturnEntry[];
  remarks?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ClaimPayment {
  id: string;
  companyId: string;
  claimId: string;
  employeeId: string;
  employeeName: string;
  claimMonthKey: string;
  instalmentNumber: number;
  amountPaid: number;
  paymentDate: string; // YYYY-MM-DD
  paymentMode: 'Cash' | 'Bank Transfer' | 'UPI';
  referenceNo?: string;
  remarks?: string;
  recordedBy: string;
  recordedAt: string;
}

export interface SiteAllowanceRun {
  id: string; // Deterministic: `${YYYY}-${MM}_${employeeId}`
  companyId: string;
  employeeId: string;
  claimMonthKey: string;
  eligiblePresentDays: number;
  eligibleDates: string[];
  dailyRate: number;
  generatedAmount: number;
  generatedAt: string;
  generatedBy: string;
}
