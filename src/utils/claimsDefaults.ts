import { CALIBRATION_DEPARTMENTS } from '../data/calibrationRoles';
import {
  CompanyClaimsSettings,
  CompanyEntitlement,
  DesignationCapConfig,
  ExpenseCategoryConfig,
} from '../types/claims';

export const DEFAULT_COMPANY_ID = 'MSIR';
export const DEFAULT_COMPANY_NAME = 'Science & Industrial Resources (MSIR India)';

export const buildDefaultEntitlement = (
  companyId: string = DEFAULT_COMPANY_ID
): CompanyEntitlement => ({
  companyId,
  companyName: DEFAULT_COMPANY_NAME,
  packageType: 'HRMS Standard',
  claimsEnabled: false,
  updatedAt: new Date().toISOString(),
  updatedBy: 'System Default (Fail-Closed)',
});

export const DEFAULT_EXPENSE_CATEGORIES: ExpenseCategoryConfig[] = [
  {
    key: 'public_transport',
    label: 'Public Transport (Bus / Train / Metro)',
    enabled: true,
    requiresReceipt: true,
    hasCap: true,
    localCap: 300,
    outstationCap: 1500,
    capByDesignation: false,
    notes: 'Ticket/receipt mandatory. Common cap across designations; excess requires justification.',
  },
  {
    key: 'cab_taxi',
    label: 'Cab / Taxi / Auto',
    enabled: true,
    requiresReceipt: true,
    hasCap: true,
    localCap: 600,
    outstationCap: 2500,
    capByDesignation: false,
    notes: 'Receipt mandatory. Common cap across designations; excess requires justification.',
  },
  {
    key: 'own_bike',
    label: 'Own Bike Travel',
    enabled: true,
    requiresReceipt: false,
    hasCap: false,
    localCap: null,
    outstationCap: null,
    capByDesignation: false,
    notes: 'Reimbursed strictly by distance entered (₹4/km default). Separate petrol bills not permitted.',
  },
  {
    key: 'lodge_hotel',
    label: 'Lodge / Hotel Stay',
    enabled: true,
    requiresReceipt: true,
    hasCap: true,
    localCap: 1500,
    outstationCap: 2500,
    capByDesignation: true,
    notes: 'Hotel bill showing amount and check-in/check-out stay dates mandatory. Caps vary by designation.',
  },
  {
    key: 'site_allowance',
    label: 'Site Allowance',
    enabled: true,
    requiresReceipt: false,
    hasCap: false,
    localCap: null,
    outstationCap: null,
    capByDesignation: false,
    notes: 'Auto-calculated from verified Present attendance days using employee-specific daily rate (uniform for local & outstation).',
  },
  {
    key: 'meals',
    label: 'Meals & Refreshments',
    enabled: true,
    requiresReceipt: false,
    hasCap: true,
    localCap: 350,
    outstationCap: 600,
    capByDesignation: true,
    notes: 'Up to ₹350/day combined (personal + advance): receipt optional. Above ₹350/day: receipt mandatory. Daily caps vary by designation.',
  },
  {
    key: 'parking',
    label: 'Parking Charges',
    enabled: true,
    requiresReceipt: true,
    hasCap: false,
    localCap: null,
    outstationCap: null,
    capByDesignation: false,
    notes: 'Actual reimbursement against parking receipt. No fixed cap.',
  },
  {
    key: 'tolls',
    label: 'Highway / FASTag Tolls',
    enabled: true,
    requiresReceipt: true,
    hasCap: false,
    localCap: null,
    outstationCap: null,
    capByDesignation: false,
    notes: 'Actual reimbursement against toll receipt. No fixed cap.',
  },
  {
    key: 'other_approved',
    label: 'Other Approved Site Expenses',
    enabled: true,
    requiresReceipt: true,
    hasCap: true,
    localCap: 500,
    outstationCap: 1500,
    capByDesignation: false,
    notes: 'Miscellaneous site consumables or emergency items with receipt & approval justification.',
  },
];

export const getTieredCapsForDesignation = (designation: string): DesignationCapConfig => {
  const lower = designation.toLowerCase();
  if (lower.includes('director') || lower.includes('chief') || lower.includes('head')) {
    return {
      designation,
      mealLocalDailyCap: 600,
      mealOutstationDailyCap: 1000,
      lodgeLocalDailyCap: 3000,
      lodgeOutstationDailyCap: 4500,
    };
  }
  if (lower.includes('manager') || lower.includes('lead') || lower.includes('signatory')) {
    return {
      designation,
      mealLocalDailyCap: 450,
      mealOutstationDailyCap: 800,
      lodgeLocalDailyCap: 2200,
      lodgeOutstationDailyCap: 3500,
    };
  }
  if (lower.includes('senior') || lower.includes('specialist')) {
    return {
      designation,
      mealLocalDailyCap: 350,
      mealOutstationDailyCap: 650,
      lodgeLocalDailyCap: 1600,
      lodgeOutstationDailyCap: 2600,
    };
  }
  return {
    designation,
    mealLocalDailyCap: 350,
    mealOutstationDailyCap: 500,
    lodgeLocalDailyCap: 1200,
    lodgeOutstationDailyCap: 2000,
  };
};

export const buildDefaultDesignationCaps = (
  extraDesignations: string[] = []
): DesignationCapConfig[] => {
  const seen = new Set<string>();
  const all: string[] = [];

  CALIBRATION_DEPARTMENTS.forEach((dept) => {
    dept.roles.forEach((r) => {
      if (!seen.has(r.toLowerCase())) {
        seen.add(r.toLowerCase());
        all.push(r);
      }
    });
  });

  extraDesignations.forEach((d) => {
    const clean = (d || '').trim();
    if (clean && !seen.has(clean.toLowerCase())) {
      seen.add(clean.toLowerCase());
      all.push(clean);
    }
  });

  return all.map(getTieredCapsForDesignation);
};

export const buildDefaultClaimsSettings = (
  companyId: string = DEFAULT_COMPANY_ID,
  extraDesignations: string[] = []
): CompanyClaimsSettings => ({
  companyId,
  ownBikeRatePerKm: 4,
  mealReceiptRequiredAbove: 350,
  submissionDeadlineDay: 3,
  allowLateSubmissionsWithException: true,
  advanceSettlementMaxDays: 30,
  allowAdvanceWhenUnsettledExists: true,
  categories: DEFAULT_EXPENSE_CATEGORIES.map((c) => ({ ...c })),
  designationCaps: buildDefaultDesignationCaps(extraDesignations),
  employeeSiteAllowance: {},
  lateSubmissionExceptions: [],
  updatedAt: new Date().toISOString(),
  updatedBy: 'System Initialization',
});
