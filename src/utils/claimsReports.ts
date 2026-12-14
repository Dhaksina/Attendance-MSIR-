import {
  ClaimPayment,
  ClaimStatus,
  CompanyClaimsSettings,
  ExpenseCategoryKey,
  MonthlyClaim,
  SiteAdvance,
  SiteAllowanceRun,
} from '../types/claims';
import { formatINR, fromPaise, toPaise } from './claimsCurrency';
import { DEFAULT_EXPENSE_CATEGORIES } from './claimsDefaults';
import { generateWorkbookXlsxBlob, generateWorkbookXlsxBytes, XlsxCellInput, XlsxSheetInput } from './xlsxBuilder';
import { getIstDateString } from './dateUtils';

export type ClaimsReportType =
  | 'monthly_expense_summary'
  | 'employee_wise_expense'
  | 'category_wise_expense'
  | 'claims_payment_report'
  | 'site_allowance_report'
  | 'employee_wise_advance_ledger'
  | 'month_wise_advance_ledger';

export const CLAIMS_REPORT_CATALOG: Array<{
  id: ClaimsReportType;
  label: string;
  description: string;
}> = [
  {
    id: 'monthly_expense_summary',
    label: '1. Monthly Expense Summary',
    description: 'Month-wise totals for claimed, personal, advance, site allowance, approved & paid.',
  },
  {
    id: 'employee_wise_expense',
    label: '2. Employee-Wise Expense Report',
    description: 'Employee-level consolidated expenses, approvals, payments & outstanding dues.',
  },
  {
    id: 'category_wise_expense',
    label: '3. Category-Wise Expense Report',
    description: 'Spend breakdown across bus/train, cab, bike, hotel, meals, parking, tolls & allowance.',
  },
  {
    id: 'claims_payment_report',
    label: '4. Claims Payment Report',
    description: 'All reimbursement payment instalments (Cash, Bank Transfer, UPI) with references.',
  },
  {
    id: 'site_allowance_report',
    label: '5. Site Allowance Report',
    description: 'Verified onsite attendance days, daily rate (₹50), generated & approved allowances.',
  },
  {
    id: 'employee_wise_advance_ledger',
    label: '6. Employee-Wise Advance Ledger',
    description: 'Site-wise advances issued, expenses adjusted, cash returns, shortfalls & open balances.',
  },
  {
    id: 'month_wise_advance_ledger',
    label: '7. Month-Wise Advance Ledger',
    description: 'Monthly roll-up of site advances issued, settled, returned & remaining balances.',
  },
];

export type PaymentFilterStatus =
  | 'ALL'
  | 'Pending Payment'
  | 'Partially Paid'
  | 'Paid'
  | 'Not Payable';

export interface ClaimsFilterCriteria {
  monthKey: string; // '' = All months, or 'YYYY-MM'
  fromDate: string; // '' or 'YYYY-MM-DD'
  toDate: string; // '' or 'YYYY-MM-DD'
  employeeId: string; // 'ALL' or specific employeeId
  category: 'ALL' | ExpenseCategoryKey;
  claimStatus: 'ALL' | ClaimStatus;
  paymentStatus: PaymentFilterStatus;
  site: string; // '' or site/customer text
}

export const DEFAULT_CLAIMS_FILTERS: ClaimsFilterCriteria = {
  monthKey: '',
  fromDate: '',
  toDate: '',
  employeeId: 'ALL',
  category: 'ALL',
  claimStatus: 'ALL',
  paymentStatus: 'ALL',
  site: '',
};

export interface RoleScopedClaimsBundle {
  claims: MonthlyClaim[];
  advances: SiteAdvance[];
  payments: ClaimPayment[];
  siteAllowanceRuns: SiteAllowanceRun[];
}

export function scopeClaimsDataByRole(params: {
  portalMode: 'employee' | 'manager' | 'admin';
  currentEmpId: string;
  assignedEmployeeIds: Set<string>;
  claims: MonthlyClaim[];
  advances: SiteAdvance[];
  payments: ClaimPayment[];
  siteAllowanceRuns: SiteAllowanceRun[];
}): RoleScopedClaimsBundle {
  const {
    portalMode,
    currentEmpId,
    assignedEmployeeIds,
    claims,
    advances,
    payments,
    siteAllowanceRuns,
  } = params;

  const empLower = currentEmpId.toLowerCase();
  const filterByScope = <T extends { employeeId?: string }>(items: T[]): T[] => {
    if (portalMode === 'admin') return items;
    if (portalMode === 'manager') {
      return items.filter((item) => item.employeeId && assignedEmployeeIds.has(item.employeeId.toLowerCase()));
    }
    return items.filter((item) => (item.employeeId || '').toLowerCase() === empLower);
  };

  return {
    claims: filterByScope(claims),
    advances: filterByScope(advances),
    payments: filterByScope(payments),
    siteAllowanceRuns: filterByScope(siteAllowanceRuns),
  };
}

function claimMatchesDateRange(claim: MonthlyClaim, fromDate: string, toDate: string): boolean {
  if (!fromDate && !toDate) return true;
  const effFrom = fromDate && toDate && fromDate > toDate ? toDate : fromDate;
  const effTo = fromDate && toDate && fromDate > toDate ? fromDate : toDate;

  const visits = claim.visits || [];
  if (visits.length > 0) {
    return visits.some((v) => {
      const vStart = v.startDate || '';
      const vEnd = v.endDate || vStart;
      if (vStart || vEnd) {
        if (effFrom && vEnd && vEnd < effFrom) return false;
        if (effTo && vStart && vStart > effTo) return false;
        return true;
      }
      return (v.expenses || []).some((e) => {
        if (!e.date) return false;
        if (effFrom && e.date < effFrom) return false;
        if (effTo && e.date > effTo) return false;
        return true;
      });
    });
  }

  // Fallback for site-allowance-only claim with 0 visits: check claimMonthKey overlap
  const monthStart = `${claim.claimMonthKey}-01`;
  const monthEnd = `${claim.claimMonthKey}-31`;
  if (effFrom && monthEnd < effFrom) return false;
  if (effTo && monthStart > effTo) return false;
  return true;
}

function dateMatchesRange(dateStr: string | undefined, fromDate: string, toDate: string): boolean {
  if (!fromDate && !toDate) return true;
  if (!dateStr) return false;
  const effFrom = fromDate && toDate && fromDate > toDate ? toDate : fromDate;
  const effTo = fromDate && toDate && fromDate > toDate ? fromDate : toDate;
  if (effFrom && dateStr < effFrom) return false;
  if (effTo && dateStr > effTo) return false;
  return true;
}

export function filterScopedClaimsData(
  scoped: RoleScopedClaimsBundle,
  filters: ClaimsFilterCriteria
): RoleScopedClaimsBundle {
  const siteQ = (filters.site || '').trim().toLowerCase();
  const empFilter = filters.employeeId && filters.employeeId !== 'ALL' ? filters.employeeId.toLowerCase() : null;

  const filteredClaims = scoped.claims.filter((claim) => {
    if (empFilter && claim.employeeId.toLowerCase() !== empFilter) return false;
    if (filters.monthKey && claim.claimMonthKey !== filters.monthKey) return false;
    if (!claimMatchesDateRange(claim, filters.fromDate, filters.toDate)) return false;
    if (filters.claimStatus !== 'ALL' && claim.status !== filters.claimStatus) return false;

    if (filters.paymentStatus !== 'ALL') {
      if (filters.paymentStatus === 'Paid' && claim.status !== 'Paid') return false;
      if (filters.paymentStatus === 'Partially Paid' && claim.status !== 'Partially Paid') return false;
      if (
        filters.paymentStatus === 'Pending Payment' &&
        !(
          (claim.outstandingPayable || 0) > 0 &&
          ['Awaiting Payment', 'Approved', 'Partially Approved', 'Partially Paid'].includes(claim.status)
        )
      ) {
        return false;
      }
      if (
        filters.paymentStatus === 'Not Payable' &&
        ['Awaiting Payment', 'Approved', 'Partially Approved', 'Partially Paid', 'Paid'].includes(claim.status)
      ) {
        return false;
      }
    }

    if (filters.category !== 'ALL') {
      if (filters.category === 'site_allowance') {
        if (!claim.siteAllowance) return false;
      } else {
        const hasCat = (claim.visits || []).some((v) =>
          (v.expenses || []).some((e) => e.category === filters.category)
        );
        if (!hasCat) return false;
      }
    }

    if (siteQ) {
      const matchesSite = (claim.visits || []).some(
        (v) =>
          (v.siteLocation || '').toLowerCase().includes(siteQ) ||
          (v.customerName || '').toLowerCase().includes(siteQ)
      );
      if (!matchesSite) return false;
    }

    return true;
  });

  const matchedClaimIds = new Set(filteredClaims.map((c) => c.id));

  const filteredAdvances = scoped.advances.filter((adv) => {
    if (empFilter && adv.employeeId.toLowerCase() !== empFilter) return false;
    if (filters.monthKey && !(adv.issuedDate || '').startsWith(filters.monthKey)) return false;
    if (!dateMatchesRange(adv.issuedDate, filters.fromDate, filters.toDate)) return false;
    if (
      siteQ &&
      !(adv.siteLocation || '').toLowerCase().includes(siteQ) &&
      !(adv.customerName || '').toLowerCase().includes(siteQ)
    ) {
      return false;
    }
    if (filters.category !== 'ALL' && filters.category !== 'site_allowance') {
      const hasCatAdj = (adv.adjustments || []).some((a) => a.category === filters.category);
      if (adv.adjustments.length > 0 && !hasCatAdj) return false;
    }
    return true;
  });

  const filteredPayments = scoped.payments.filter((pay) => {
    if (empFilter && pay.employeeId.toLowerCase() !== empFilter) return false;
    if (filters.monthKey && pay.claimMonthKey !== filters.monthKey) return false;
    if (!dateMatchesRange(pay.paymentDate, filters.fromDate, filters.toDate)) return false;
    if (
      (filters.claimStatus !== 'ALL' || filters.category !== 'ALL' || filters.paymentStatus !== 'ALL' || siteQ) &&
      !matchedClaimIds.has(pay.claimId)
    ) {
      return false;
    }
    return true;
  });

  const filteredRuns = scoped.siteAllowanceRuns.filter((run) => {
    if (empFilter && run.employeeId.toLowerCase() !== empFilter) return false;
    if (filters.monthKey && run.claimMonthKey !== filters.monthKey) return false;
    if (!dateMatchesRange(`${run.claimMonthKey}-01`, filters.fromDate ? `${filters.fromDate.slice(0, 7)}-01` : '', filters.toDate)) {
      return false;
    }
    return true;
  });

  return {
    claims: filteredClaims,
    advances: filteredAdvances,
    payments: filteredPayments,
    siteAllowanceRuns: filteredRuns,
  };
}

export interface ClaimsDashboardKpis {
  totalClaimsCount: number;
  totalSubmittedCount: number;
  pendingManagerCount: number;
  pendingAdminCount: number;
  approvedClaimsCount: number;
  returnedClaimsCount: number;
  rejectedClaimsCount: number;
  totalClaimedAmount: number;
  pendingAmount: number;
  approvedAmount: number;
  paidAmount: number;
  outstandingPaymentAmount: number;
  advanceBalanceTotal: number;
  advanceShortfallTotal: number;
  siteAllowanceTotal: number;
  siteAllowanceDaysCount: number;
}

export function computeClaimsDashboardKpis(data: RoleScopedClaimsBundle): ClaimsDashboardKpis {
  let totalSubmittedCount = 0;
  let pendingManagerCount = 0;
  let pendingAdminCount = 0;
  let approvedClaimsCount = 0;
  let returnedClaimsCount = 0;
  let rejectedClaimsCount = 0;

  let totalClaimedPaise = 0;
  let pendingAmountPaise = 0;
  let approvedAmountPaise = 0;
  let paidAmountPaise = 0;
  let outstandingPaise = 0;
  let siteAllowancePaise = 0;
  let siteAllowanceDaysCount = 0;

  const APPROVED_OR_BEYOND = new Set<ClaimStatus>([
    'Approved',
    'Partially Approved',
    'Awaiting Payment',
    'Partially Paid',
    'Paid',
  ]);
  const MANAGER_APPROVED_OR_BEYOND = new Set<ClaimStatus>([
    'Manager Approved',
    'Pending Admin Review',
    'Approved',
    'Partially Approved',
    'Awaiting Payment',
    'Partially Paid',
    'Paid',
  ]);

  for (const c of data.claims) {
    if (c.status !== 'Draft') totalSubmittedCount += 1;
    if (c.status === 'Submitted') pendingManagerCount += 1;
    if (c.status === 'Manager Approved' || c.status === 'Pending Admin Review') pendingAdminCount += 1;
    if (MANAGER_APPROVED_OR_BEYOND.has(c.status)) approvedClaimsCount += 1;
    if (c.status === 'Returned') returnedClaimsCount += 1;
    if (c.status === 'Rejected') rejectedClaimsCount += 1;

    const cClaimedPaise = toPaise(Number(c.totalClaimed || 0));
    totalClaimedPaise += cClaimedPaise;

    if (c.status === 'Submitted' || c.status === 'Manager Approved' || c.status === 'Pending Admin Review') {
      pendingAmountPaise += cClaimedPaise;
    }

    if (APPROVED_OR_BEYOND.has(c.status)) {
      approvedAmountPaise += toPaise(Number(c.totalApproved || 0));
      outstandingPaise += toPaise(Number(c.outstandingPayable || 0));
    }

    paidAmountPaise += toPaise(Number(c.totalPaid || 0));

    if (c.siteAllowance && c.siteAllowance.status !== 'Rejected') {
      siteAllowancePaise += toPaise(
        Number(c.siteAllowance.approvedAmount ?? c.siteAllowance.generatedAmount ?? 0)
      );
      siteAllowanceDaysCount += Number(c.siteAllowance.eligiblePresentDays || 0);
    }
  }

  let advanceBalancePaise = 0;
  let advanceShortfallPaise = 0;
  for (const adv of data.advances) {
    if (adv.settlementStatus !== 'Closed') {
      advanceBalancePaise += toPaise(Number(adv.outstandingBalance || 0));
      advanceShortfallPaise += toPaise(Number(adv.shortfallDueAmount || 0));
    }
  }

  return {
    totalClaimsCount: data.claims.length,
    totalSubmittedCount,
    pendingManagerCount,
    pendingAdminCount,
    approvedClaimsCount,
    returnedClaimsCount,
    rejectedClaimsCount,
    totalClaimedAmount: fromPaise(totalClaimedPaise),
    pendingAmount: fromPaise(pendingAmountPaise),
    approvedAmount: fromPaise(approvedAmountPaise),
    paidAmount: fromPaise(paidAmountPaise),
    outstandingPaymentAmount: fromPaise(outstandingPaise),
    advanceBalanceTotal: fromPaise(advanceBalancePaise),
    advanceShortfallTotal: fromPaise(advanceShortfallPaise),
    siteAllowanceTotal: fromPaise(siteAllowancePaise),
    siteAllowanceDaysCount,
  };
}

const cellH = (v: string): XlsxCellInput => ({ value: v, style: 'header' });
const cellB = (v: string | number): XlsxCellInput => ({ value: v, style: 'bold' });
const cellNum = (paise: number, bold = false): XlsxCellInput => ({
  value: fromPaise(paise),
  style: bold ? 'bold' : 'number',
});

function getCategoryLabel(key: ExpenseCategoryKey, settings?: CompanyClaimsSettings): string {
  const fromSettings = settings?.categories.find((c) => c.key === key)?.label;
  if (fromSettings) return fromSettings;
  return DEFAULT_EXPENSE_CATEGORIES.find((c) => c.key === key)?.label || key;
}

function letterCol(colCount: number): string {
  let n = colCount;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function buildStandardSheet(params: {
  name: string;
  title: string;
  subtitle: string;
  headers: string[];
  columns: number[];
  rows: (string | number | XlsxCellInput)[][];
  totalsRow?: (string | number | XlsxCellInput)[];
}): XlsxSheetInput {
  const endCol = letterCol(params.headers.length);
  const emptyRow: (string | number | XlsxCellInput)[] = [
    { value: 'No matching records found for selected filters.', style: 'data' },
    ...params.headers.slice(1).map(() => ''),
  ];
  const bodyRows: (string | number | XlsxCellInput)[][] =
    params.rows.length > 0 ? params.rows : [emptyRow];

  const allRows: (string | number | boolean | null | undefined | XlsxCellInput)[][] = [
    [{ value: params.title, style: 'title' }],
    [{ value: params.subtitle, style: 'subtitle' }],
    params.headers.map(cellH),
    ...bodyRows,
    ...(params.totalsRow ? [params.totalsRow] : []),
  ];

  return {
    name: params.name,
    columns: params.columns,
    merges: [`A1:${endCol}1`, `A2:${endCol}2`],
    rows: allRows,
  };
}

export function buildClaimsReportSheets(params: {
  reportType: ClaimsReportType;
  data: RoleScopedClaimsBundle;
  companyName: string;
  portalMode: 'employee' | 'manager' | 'admin';
  filters: ClaimsFilterCriteria;
  settings?: CompanyClaimsSettings;
}): { filename: string; sheets: XlsxSheetInput[] } {
  const { reportType, data, companyName, portalMode, filters, settings } = params;
  const todayIst = getIstDateString();
  const filterDesc = [
    `Scope: ${portalMode.toUpperCase()}`,
    `Month: ${filters.monthKey || 'All'}`,
    filters.fromDate || filters.toDate ? `Dates: ${filters.fromDate || '...'} to ${filters.toDate || '...'}` : null,
    filters.employeeId !== 'ALL' ? `Employee: ${filters.employeeId}` : null,
    filters.category !== 'ALL' ? `Category: ${filters.category}` : null,
    filters.claimStatus !== 'ALL' ? `Status: ${filters.claimStatus}` : null,
    `Generated: ${todayIst} IST`,
  ]
    .filter(Boolean)
    .join(' | ');

  if (reportType === 'monthly_expense_summary') {
    const byMonth = new Map<
      string,
      {
        claimsCount: number;
        visitsCount: number;
        claimedPaise: number;
        personalPaise: number;
        advancePaise: number;
        allowancePaise: number;
        approvedPaise: number;
        paidPaise: number;
        outstandingPaise: number;
      }
    >();

    for (const c of data.claims) {
      const m = c.claimMonthKey || 'Unknown';
      const cur = byMonth.get(m) || {
        claimsCount: 0,
        visitsCount: 0,
        claimedPaise: 0,
        personalPaise: 0,
        advancePaise: 0,
        allowancePaise: 0,
        approvedPaise: 0,
        paidPaise: 0,
        outstandingPaise: 0,
      };
      cur.claimsCount += 1;
      cur.visitsCount += (c.visits || []).length;
      cur.claimedPaise += toPaise(Number(c.totalClaimed || 0));
      cur.personalPaise += toPaise(Number(c.personalClaimed || 0));
      cur.advancePaise += toPaise(Number(c.advanceClaimed || 0));
      if (c.siteAllowance && c.siteAllowance.status !== 'Rejected') {
        cur.allowancePaise += toPaise(Number(c.siteAllowance.approvedAmount ?? c.siteAllowance.generatedAmount ?? 0));
      }
      cur.approvedPaise += toPaise(Number(c.totalApproved || 0));
      cur.paidPaise += toPaise(Number(c.totalPaid || 0));
      cur.outstandingPaise += toPaise(Number(c.outstandingPayable || 0));
      byMonth.set(m, cur);
    }

    const sortedMonths = Array.from(byMonth.entries()).sort((a, b) => b[0].localeCompare(a[0]));
    let sumClaims = 0, sumVisits = 0, sumClaimed = 0, sumPers = 0, sumAdv = 0, sumSa = 0, sumApp = 0, sumPaid = 0, sumOut = 0;

    const rows = sortedMonths.map(([monthKey, m]) => {
      sumClaims += m.claimsCount;
      sumVisits += m.visitsCount;
      sumClaimed += m.claimedPaise;
      sumPers += m.personalPaise;
      sumAdv += m.advancePaise;
      sumSa += m.allowancePaise;
      sumApp += m.approvedPaise;
      sumPaid += m.paidPaise;
      sumOut += m.outstandingPaise;
      return [
        monthKey,
        m.claimsCount,
        m.visitsCount,
        cellNum(m.claimedPaise),
        cellNum(m.personalPaise),
        cellNum(m.advancePaise),
        cellNum(m.allowancePaise),
        cellNum(m.approvedPaise),
        cellNum(m.paidPaise),
        cellNum(m.outstandingPaise),
      ];
    });

    return {
      filename: `Claims_Monthly_Expense_Summary_${todayIst}.xlsx`,
      sheets: [
        buildStandardSheet({
          name: 'Monthly Summary',
          title: `${companyName} — Monthly Expense Summary`,
          subtitle: filterDesc,
          headers: [
            'Claim Month',
            'Claims Count',
            'Site Visits',
            'Total Claimed (INR)',
            'Personal Funds (INR)',
            'Advance Used (INR)',
            'Site Allowance (INR)',
            'Total Approved (INR)',
            'Total Paid (INR)',
            'Outstanding Payable (INR)',
          ],
          columns: [14, 14, 13, 18, 18, 18, 18, 18, 18, 22],
          rows,
          totalsRow: [
            cellB('GRAND TOTAL'),
            cellB(sumClaims),
            cellB(sumVisits),
            cellNum(sumClaimed, true),
            cellNum(sumPers, true),
            cellNum(sumAdv, true),
            cellNum(sumSa, true),
            cellNum(sumApp, true),
            cellNum(sumPaid, true),
            cellNum(sumOut, true),
          ],
        }),
      ],
    };
  }

  if (reportType === 'employee_wise_expense') {
    const byEmp = new Map<
      string,
      {
        employeeId: string;
        employeeName: string;
        department: string;
        designation: string;
        claimsCount: number;
        personalPaise: number;
        advancePaise: number;
        allowancePaise: number;
        claimedPaise: number;
        approvedPaise: number;
        paidPaise: number;
        outstandingPaise: number;
      }
    >();

    for (const c of data.claims) {
      const key = c.employeeId;
      const cur = byEmp.get(key) || {
        employeeId: c.employeeId,
        employeeName: c.employeeName || c.employeeId,
        department: c.department || '-',
        designation: c.designation || '-',
        claimsCount: 0,
        personalPaise: 0,
        advancePaise: 0,
        allowancePaise: 0,
        claimedPaise: 0,
        approvedPaise: 0,
        paidPaise: 0,
        outstandingPaise: 0,
      };
      cur.claimsCount += 1;
      cur.personalPaise += toPaise(Number(c.personalClaimed || 0));
      cur.advancePaise += toPaise(Number(c.advanceClaimed || 0));
      if (c.siteAllowance && c.siteAllowance.status !== 'Rejected') {
        cur.allowancePaise += toPaise(Number(c.siteAllowance.approvedAmount ?? c.siteAllowance.generatedAmount ?? 0));
      }
      cur.claimedPaise += toPaise(Number(c.totalClaimed || 0));
      cur.approvedPaise += toPaise(Number(c.totalApproved || 0));
      cur.paidPaise += toPaise(Number(c.totalPaid || 0));
      cur.outstandingPaise += toPaise(Number(c.outstandingPayable || 0));
      byEmp.set(key, cur);
    }

    const sorted = Array.from(byEmp.values()).sort((a, b) => a.employeeId.localeCompare(b.employeeId));
    let tClaims = 0, tPers = 0, tAdv = 0, tSa = 0, tClaimed = 0, tApp = 0, tPaid = 0, tOut = 0;
    const rows = sorted.map((e) => {
      tClaims += e.claimsCount;
      tPers += e.personalPaise;
      tAdv += e.advancePaise;
      tSa += e.allowancePaise;
      tClaimed += e.claimedPaise;
      tApp += e.approvedPaise;
      tPaid += e.paidPaise;
      tOut += e.outstandingPaise;
      return [
        e.employeeId,
        e.employeeName,
        e.department,
        e.designation,
        e.claimsCount,
        cellNum(e.personalPaise),
        cellNum(e.advancePaise),
        cellNum(e.allowancePaise),
        cellNum(e.claimedPaise),
        cellNum(e.approvedPaise),
        cellNum(e.paidPaise),
        cellNum(e.outstandingPaise),
      ];
    });

    return {
      filename: `Claims_Employee_Wise_Expenses_${todayIst}.xlsx`,
      sheets: [
        buildStandardSheet({
          name: 'Employee Expenses',
          title: `${companyName} — Employee-Wise Expense Report`,
          subtitle: filterDesc,
          headers: [
            'Employee ID',
            'Employee Name',
            'Department',
            'Designation',
            'Claims',
            'Personal Funds (INR)',
            'Advance Used (INR)',
            'Site Allowance (INR)',
            'Total Claimed (INR)',
            'Approved (INR)',
            'Paid (INR)',
            'Outstanding Due (INR)',
          ],
          columns: [14, 22, 18, 22, 10, 18, 18, 18, 18, 16, 16, 20],
          rows,
          totalsRow: [
            cellB('TOTAL'),
            cellB(`${sorted.length} Employee(s)`),
            '',
            '',
            cellB(tClaims),
            cellNum(tPers, true),
            cellNum(tAdv, true),
            cellNum(tSa, true),
            cellNum(tClaimed, true),
            cellNum(tApp, true),
            cellNum(tPaid, true),
            cellNum(tOut, true),
          ],
        }),
      ],
    };
  }

  if (reportType === 'category_wise_expense') {
    const byCat = new Map<
      ExpenseCategoryKey,
      {
        category: ExpenseCategoryKey;
        entriesCount: number;
        localPaise: number;
        outstationPaise: number;
        personalPaise: number;
        advancePaise: number;
        totalPaise: number;
        excessPaise: number;
      }
    >();

    const ensureCat = (cat: ExpenseCategoryKey) => {
      if (!byCat.has(cat)) {
        byCat.set(cat, {
          category: cat,
          entriesCount: 0,
          localPaise: 0,
          outstationPaise: 0,
          personalPaise: 0,
          advancePaise: 0,
          totalPaise: 0,
          excessPaise: 0,
        });
      }
      return byCat.get(cat)!;
    };

    for (const c of data.claims) {
      for (const v of c.visits || []) {
        for (const exp of v.expenses || []) {
          if (filters.category !== 'ALL' && exp.category !== filters.category) continue;
          const bucket = ensureCat(exp.category);
          const p = toPaise(Number(exp.claimedAmount || 0));
          bucket.entriesCount += 1;
          bucket.totalPaise += p;
          if ((exp.travelScope || v.travelScope) === 'Outstation') {
            bucket.outstationPaise += p;
          } else {
            bucket.localPaise += p;
          }
          if (exp.paymentSource === 'advance' || Boolean(exp.settledViaAdvanceId)) {
            bucket.advancePaise += p;
          } else {
            bucket.personalPaise += p;
          }
          bucket.excessPaise += toPaise(Number(exp.excessAmount || 0));
        }
      }

      if (
        c.siteAllowance &&
        c.siteAllowance.status !== 'Rejected' &&
        (filters.category === 'ALL' || filters.category === 'site_allowance')
      ) {
        const bucket = ensureCat('site_allowance');
        const saPaise = toPaise(
          Number(c.siteAllowance.approvedAmount ?? c.siteAllowance.generatedAmount ?? 0)
        );
        if (saPaise > 0) {
          bucket.entriesCount += Number(c.siteAllowance.eligiblePresentDays || 0);
          bucket.localPaise += saPaise;
          bucket.personalPaise += saPaise;
          bucket.totalPaise += saPaise;
        }
      }
    }

    const sorted = Array.from(byCat.values()).sort((a, b) => b.totalPaise - a.totalPaise);
    let tCount = 0, tLoc = 0, tOut = 0, tPers = 0, tAdv = 0, tTot = 0, tExc = 0;
    const rows = sorted.map((cat) => {
      tCount += cat.entriesCount;
      tLoc += cat.localPaise;
      tOut += cat.outstationPaise;
      tPers += cat.personalPaise;
      tAdv += cat.advancePaise;
      tTot += cat.totalPaise;
      tExc += cat.excessPaise;
      return [
        cat.category,
        getCategoryLabel(cat.category, settings),
        cat.entriesCount,
        cellNum(cat.localPaise),
        cellNum(cat.outstationPaise),
        cellNum(cat.personalPaise),
        cellNum(cat.advancePaise),
        cellNum(cat.totalPaise),
        cellNum(cat.excessPaise),
      ];
    });

    return {
      filename: `Claims_Category_Wise_Expenses_${todayIst}.xlsx`,
      sheets: [
        buildStandardSheet({
          name: 'Category Expenses',
          title: `${companyName} — Category-Wise Expense Report`,
          subtitle: filterDesc,
          headers: [
            'Category Key',
            'Expense Category',
            'Items / Days',
            'Local Spend (INR)',
            'Outstation Spend (INR)',
            'Personal Funds (INR)',
            'Advance Used (INR)',
            'Total Claimed (INR)',
            'Excess Flagged (INR)',
          ],
          columns: [18, 32, 13, 18, 20, 18, 18, 18, 18],
          rows,
          totalsRow: [
            cellB('TOTAL'),
            cellB(`${sorted.length} Categories`),
            cellB(tCount),
            cellNum(tLoc, true),
            cellNum(tOut, true),
            cellNum(tPers, true),
            cellNum(tAdv, true),
            cellNum(tTot, true),
            cellNum(tExc, true),
          ],
        }),
      ],
    };
  }

  if (reportType === 'claims_payment_report') {
    const sorted = [...data.payments].sort((a, b) => (b.paymentDate || '').localeCompare(a.paymentDate || ''));
    let sumPaid = 0;
    const rows = sorted.map((p) => {
      const paise = toPaise(Number(p.amountPaid || 0));
      sumPaid += paise;
      return [
        p.id,
        p.paymentDate,
        p.employeeId,
        p.employeeName,
        p.claimMonthKey,
        p.claimId,
        p.instalmentNumber,
        p.paymentMode,
        p.referenceNo || '-',
        cellNum(paise),
        p.recordedBy,
        p.remarks || '-',
      ];
    });

    return {
      filename: `Claims_Payment_Report_${todayIst}.xlsx`,
      sheets: [
        buildStandardSheet({
          name: 'Payments Ledger',
          title: `${companyName} — Claims Payment Report`,
          subtitle: filterDesc,
          headers: [
            'Payment ID',
            'Payment Date (IST)',
            'Employee ID',
            'Employee Name',
            'Claim Month',
            'Claim ID',
            'Instalment #',
            'Payment Mode',
            'Reference No',
            'Amount Paid (INR)',
            'Recorded By',
            'Remarks',
          ],
          columns: [20, 16, 14, 22, 12, 26, 13, 15, 18, 18, 22, 28],
          rows,
          totalsRow: [
            cellB('TOTAL PAYMENTS'),
            cellB(`${sorted.length} Instalment(s)`),
            '',
            '',
            '',
            '',
            '',
            '',
            '',
            cellNum(sumPaid, true),
            '',
            '',
          ],
        }),
      ],
    };
  }

  if (reportType === 'site_allowance_report') {
    // Prefer live claim siteAllowance records (includes status & admin edits), fallback to standalone runs not on claim
    const rowsList: Array<{
      monthKey: string;
      empId: string;
      empName: string;
      days: number;
      excludedHalf: number;
      ratePaise: number;
      genPaise: number;
      appPaise: number;
      status: string;
      dates: string;
      remarks: string;
    }> = [];
    const coveredRunKeys = new Set<string>();

    for (const c of data.claims) {
      if (!c.siteAllowance) continue;
      const sa = c.siteAllowance;
      coveredRunKeys.add(`${c.claimMonthKey}_${c.employeeId}`);
      rowsList.push({
        monthKey: c.claimMonthKey,
        empId: c.employeeId,
        empName: c.employeeName,
        days: Number(sa.eligiblePresentDays || 0),
        excludedHalf: Number(sa.excludedHalfDaysCount || 0),
        ratePaise: toPaise(Number(sa.dailyRate || 50)),
        genPaise: toPaise(Number(sa.generatedAmount || 0)),
        appPaise: toPaise(Number(sa.status === 'Rejected' ? 0 : sa.approvedAmount ?? sa.generatedAmount ?? 0)),
        status: sa.status,
        dates: (sa.eligibleDates || []).join(', ') || 'None',
        remarks: sa.adminRemarks || '-',
      });
    }

    for (const run of data.siteAllowanceRuns) {
      const k = `${run.claimMonthKey}_${run.employeeId}`;
      if (coveredRunKeys.has(k)) continue;
      rowsList.push({
        monthKey: run.claimMonthKey,
        empId: run.employeeId,
        empName: run.employeeId,
        days: Number(run.eligiblePresentDays || 0),
        excludedHalf: 0,
        ratePaise: toPaise(Number(run.dailyRate || 50)),
        genPaise: toPaise(Number(run.generatedAmount || 0)),
        appPaise: toPaise(Number(run.generatedAmount || 0)),
        status: 'Generated',
        dates: (run.eligibleDates || []).join(', ') || 'None',
        remarks: run.generatedBy || '-',
      });
    }

    rowsList.sort((a, b) => b.monthKey.localeCompare(a.monthKey) || a.empId.localeCompare(b.empId));
    let sumDays = 0, sumGen = 0, sumApp = 0;
    const rows = rowsList.map((r) => {
      sumDays += r.days;
      sumGen += r.genPaise;
      sumApp += r.appPaise;
      return [
        r.monthKey,
        r.empId,
        r.empName,
        r.days,
        r.excludedHalf,
        cellNum(r.ratePaise),
        cellNum(r.genPaise),
        cellNum(r.appPaise),
        r.status,
        r.dates,
        r.remarks,
      ];
    });

    return {
      filename: `Claims_Site_Allowance_Report_${todayIst}.xlsx`,
      sheets: [
        buildStandardSheet({
          name: 'Site Allowance',
          title: `${companyName} — Automatic Site Allowance Report`,
          subtitle: filterDesc,
          headers: [
            'Month',
            'Employee ID',
            'Employee Name',
            'Onsite Days',
            'Excluded Half-Days',
            'Daily Rate (INR)',
            'Generated (INR)',
            'Approved (INR)',
            'Status',
            'Verified Onsite Dates',
            'Admin Remarks',
          ],
          columns: [12, 14, 22, 13, 18, 16, 16, 16, 14, 34, 28],
          rows,
          totalsRow: [
            cellB('TOTAL'),
            cellB(`${rowsList.length} Record(s)`),
            '',
            cellB(sumDays),
            '',
            '',
            cellNum(sumGen, true),
            cellNum(sumApp, true),
            '',
            '',
            '',
          ],
        }),
      ],
    };
  }

  if (reportType === 'employee_wise_advance_ledger') {
    const sorted = [...data.advances].sort((a, b) => (b.issuedDate || '').localeCompare(a.issuedDate || ''));
    let tIssued = 0, tAdj = 0, tCash = 0, tShortDue = 0, tReimb = 0, tOut = 0;
    const rows = sorted.map((adv) => {
      const issuedP = toPaise(Number(adv.issuedAmount || 0));
      const adjP = toPaise(Number(adv.expensesAdjustedAmount || 0));
      const cashP = toPaise(Number(adv.cashReturnedAmount || 0));
      const shortDueP = toPaise(Number(adv.shortfallDueAmount || 0));
      const reimbP = toPaise(Number(adv.excessReimbursedAmount || 0));
      const outP = toPaise(Number(adv.outstandingBalance || 0));
      const isOverdue =
        adv.settlementStatus !== 'Settled' &&
        adv.settlementStatus !== 'Closed' &&
        Boolean(adv.settlementDueDate) &&
        adv.settlementDueDate < todayIst;

      tIssued += issuedP;
      tAdj += adjP;
      tCash += cashP;
      tShortDue += shortDueP;
      tReimb += reimbP;
      tOut += outP;

      return [
        adv.id,
        adv.employeeId,
        adv.employeeName,
        adv.customerName,
        adv.siteLocation,
        adv.issuedDate,
        adv.settlementDueDate,
        isOverdue ? 'OVERDUE' : 'On Schedule',
        cellNum(issuedP),
        cellNum(adjP),
        cellNum(cashP),
        cellNum(shortDueP),
        cellNum(reimbP),
        cellNum(outP),
        adv.settlementStatus,
        adv.unsettledExceptionFlag ? adv.unsettledExceptionReason || 'Yes' : 'No',
      ];
    });

    return {
      filename: `Claims_Employee_Advance_Ledger_${todayIst}.xlsx`,
      sheets: [
        buildStandardSheet({
          name: 'Employee Advance Ledger',
          title: `${companyName} — Employee-Wise Advance Ledger`,
          subtitle: filterDesc,
          headers: [
            'Advance ID',
            'Employee ID',
            'Employee Name',
            'Customer',
            'Site Location',
            'Issued Date',
            'Due Date',
            'Due Status',
            'Issued (INR)',
            'Expenses Adjusted (INR)',
            'Cash Returned (INR)',
            'Shortfall Due (INR)',
            'Shortfall Reimbursed (INR)',
            'Remaining Balance (INR)',
            'Ledger Status',
            'Exception Note',
          ],
          columns: [22, 14, 22, 18, 18, 13, 13, 13, 15, 20, 18, 18, 22, 20, 16, 26],
          rows,
          totalsRow: [
            cellB('TOTAL'),
            cellB(`${sorted.length} Ledger(s)`),
            '',
            '',
            '',
            '',
            '',
            '',
            cellNum(tIssued, true),
            cellNum(tAdj, true),
            cellNum(tCash, true),
            cellNum(tShortDue, true),
            cellNum(tReimb, true),
            cellNum(tOut, true),
            '',
            '',
          ],
        }),
      ],
    };
  }

  // 7. month_wise_advance_ledger
  const byAdvMonth = new Map<
    string,
    {
      count: number;
      overdueCount: number;
      issuedP: number;
      adjP: number;
      cashP: number;
      shortDueP: number;
      reimbP: number;
      outP: number;
    }
  >();

  for (const adv of data.advances) {
    const m = (adv.issuedDate || '').slice(0, 7) || 'Unknown';
    const cur = byAdvMonth.get(m) || {
      count: 0,
      overdueCount: 0,
      issuedP: 0,
      adjP: 0,
      cashP: 0,
      shortDueP: 0,
      reimbP: 0,
      outP: 0,
    };
    const isOverdue =
      adv.settlementStatus !== 'Settled' &&
      adv.settlementStatus !== 'Closed' &&
      Boolean(adv.settlementDueDate) &&
      adv.settlementDueDate < todayIst;
    cur.count += 1;
    if (isOverdue) cur.overdueCount += 1;
    cur.issuedP += toPaise(Number(adv.issuedAmount || 0));
    cur.adjP += toPaise(Number(adv.expensesAdjustedAmount || 0));
    cur.cashP += toPaise(Number(adv.cashReturnedAmount || 0));
    cur.shortDueP += toPaise(Number(adv.shortfallDueAmount || 0));
    cur.reimbP += toPaise(Number(adv.excessReimbursedAmount || 0));
    cur.outP += toPaise(Number(adv.outstandingBalance || 0));
    byAdvMonth.set(m, cur);
  }

  const sortedAdvMonths = Array.from(byAdvMonth.entries()).sort((a, b) => b[0].localeCompare(a[0]));
  let mCnt = 0, mOver = 0, mIss = 0, mAdj = 0, mCash = 0, mShortDue = 0, mReimb = 0, mOut = 0;
  const advMonthRows = sortedAdvMonths.map(([monthKey, m]) => {
    mCnt += m.count;
    mOver += m.overdueCount;
    mIss += m.issuedP;
    mAdj += m.adjP;
    mCash += m.cashP;
    mShortDue += m.shortDueP;
    mReimb += m.reimbP;
    mOut += m.outP;
    return [
      monthKey,
      m.count,
      m.overdueCount,
      cellNum(m.issuedP),
      cellNum(m.adjP),
      cellNum(m.cashP),
      cellNum(m.shortDueP),
      cellNum(m.reimbP),
      cellNum(m.outP),
    ];
  });

  return {
    filename: `Claims_Month_Wise_Advance_Ledger_${todayIst}.xlsx`,
    sheets: [
      buildStandardSheet({
        name: 'Month Advance Ledger',
        title: `${companyName} — Month-Wise Advance Ledger`,
        subtitle: filterDesc,
        headers: [
          'Issue Month',
          'Advances Issued',
          'Overdue Count',
          'Total Issued (INR)',
          'Expenses Adjusted (INR)',
          'Cash Returned (INR)',
          'Shortfall Due (INR)',
          'Shortfall Reimbursed (INR)',
          'Remaining Outstanding (INR)',
        ],
        columns: [14, 16, 15, 18, 22, 18, 18, 22, 24],
        rows: advMonthRows,
        totalsRow: [
          cellB('GRAND TOTAL'),
          cellB(mCnt),
          cellB(mOver),
          cellNum(mIss, true),
          cellNum(mAdj, true),
          cellNum(mCash, true),
          cellNum(mShortDue, true),
          cellNum(mReimb, true),
          cellNum(mOut, true),
        ],
      }),
    ],
  };
}

export function generateClaimsReportXlsxBytes(params: {
  reportType: ClaimsReportType;
  data: RoleScopedClaimsBundle;
  companyName: string;
  portalMode: 'employee' | 'manager' | 'admin';
  filters: ClaimsFilterCriteria;
  settings?: CompanyClaimsSettings;
}): { filename: string; bytes: Uint8Array } {
  const { filename, sheets } = buildClaimsReportSheets(params);
  return { filename, bytes: generateWorkbookXlsxBytes(sheets) };
}

export function downloadClaimsExcelReport(params: {
  reportType: ClaimsReportType;
  data: RoleScopedClaimsBundle;
  companyName: string;
  portalMode: 'employee' | 'manager' | 'admin';
  filters: ClaimsFilterCriteria;
  settings?: CompanyClaimsSettings;
}): string {
  const { filename, sheets } = buildClaimsReportSheets(params);
  const blob = generateWorkbookXlsxBlob(sheets);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  void formatINR;
  return filename;
}
