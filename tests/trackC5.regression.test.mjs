import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import jitiFactory from 'jiti';

const jiti = jitiFactory(import.meta.url, { interopDefault: true });
const claimsReports = jiti('../src/utils/claimsReports.ts');

function parseZipFileEntries(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  const files = new Map();
  let offset = 0;

  while (offset + 30 <= bytes.length) {
    const sig = view.getUint32(offset, true);
    if (sig !== 0x04034b50) break;
    const compSize = view.getUint32(offset + 18, true);
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const fileName = decoder.decode(bytes.subarray(nameStart, nameStart + nameLen));
    const fileContent = decoder.decode(bytes.subarray(dataStart, dataStart + compSize));
    files.set(fileName, fileContent);
    offset = dataStart + compSize;
  }
  return files;
}

const sampleClaims = [
  {
    id: 'C5_E1_2026-12',
    companyId: 'MSIR',
    employeeId: 'E1',
    employeeName: '=CMD|calc', // Formula injection test vector
    department: 'Calibration',
    designation: 'Calibration Engineer',
    managerEmployeeId: 'M1',
    claimYear: 2026,
    claimMonth: 12,
    claimMonthKey: '2026-12',
    status: 'Awaiting Payment',
    currentVersion: 2,
    visits: [
      {
        id: 'V1',
        customerName: 'Ansell India',
        siteLocation: 'Erode Plant',
        travelScope: 'Outstation',
        startDate: '2026-12-03',
        endDate: '2026-12-04',
        expenses: [
          {
            id: 'EXP1',
            date: '2026-12-03',
            category: 'public_transport',
            travelScope: 'Outstation',
            description: '@SUM(1+1) Express Bus',
            claimedAmount: 450.25,
            approvedAmount: 450.25,
            paymentSource: 'advance',
            advanceId: 'ADV1',
            receipts: [],
            isAboveCap: false,
            excessAmount: 0,
            status: 'Approved',
          },
          {
            id: 'EXP2',
            date: '2026-12-04',
            category: 'own_bike',
            travelScope: 'Local',
            description: 'Local follow-up',
            kilometres: 20,
            ratePerKm: 4.5,
            claimedAmount: 90,
            approvedAmount: 90,
            paymentSource: 'personal',
            receipts: [],
            isAboveCap: false,
            excessAmount: 0,
            status: 'Approved',
          },
        ],
      },
    ],
    siteAllowance: {
      id: 'SA_E1_2026-12',
      claimMonth: '2026-12',
      eligiblePresentDays: 2,
      eligibleDates: ['2026-12-03', '2026-12-04'],
      excludedHalfDaysCount: 0,
      dailyRate: 50,
      generatedAmount: 100,
      approvedAmount: 100,
      status: 'Approved',
      generatedAt: '2026-12-05T10:00:00.000Z',
    },
    totalClaimed: 640.25,
    personalClaimed: 190,
    advanceClaimed: 450.25,
    totalApproved: 640.25,
    totalPaid: 300,
    outstandingPayable: 340.25,
    hasExcessClaims: false,
    isLateSubmission: false,
    createdAt: '2026-12-04T10:00:00.000Z',
    updatedAt: '2026-12-06T10:00:00.000Z',
  },
  {
    id: 'C5_E2_2026-11',
    companyId: 'MSIR',
    employeeId: 'E2_UNASSIGNED',
    employeeName: 'Unassigned Staff',
    department: 'Mechanical',
    designation: 'Senior Engineer',
    managerEmployeeId: 'M_OTHER',
    claimYear: 2026,
    claimMonth: 11,
    claimMonthKey: '2026-11',
    status: 'Paid',
    currentVersion: 2,
    visits: [
      {
        id: 'V2',
        customerName: 'TVS Motors',
        siteLocation: 'Hosur',
        travelScope: 'Local',
        startDate: '2026-11-12',
        endDate: '2026-11-12',
        expenses: [
          {
            id: 'EXP3',
            date: '2026-11-12',
            category: 'meals',
            travelScope: 'Local',
            description: '+Lunch with vendor',
            claimedAmount: 400,
            approvedAmount: 350,
            paymentSource: 'personal',
            receipts: [],
            isAboveCap: true,
            excessAmount: 50,
            excessJustification: 'Team lunch',
            status: 'Partially Approved',
          },
        ],
      },
    ],
    siteAllowance: null,
    totalClaimed: 400,
    personalClaimed: 400,
    advanceClaimed: 0,
    totalApproved: 350,
    totalPaid: 350,
    outstandingPayable: 0,
    hasExcessClaims: true,
    isLateSubmission: false,
    createdAt: '2026-11-12T10:00:00.000Z',
    updatedAt: '2026-11-20T10:00:00.000Z',
  },
  {
    id: 'C5_E1_2026-12_PENDING',
    companyId: 'MSIR',
    employeeId: 'E1',
    employeeName: '=CMD|calc',
    department: 'Calibration',
    designation: 'Calibration Engineer',
    managerEmployeeId: 'M1',
    claimYear: 2026,
    claimMonth: 12,
    claimMonthKey: '2026-12',
    status: 'Submitted',
    currentVersion: 1,
    visits: [
      {
        id: 'V3',
        customerName: 'Hyundai',
        siteLocation: 'Sriperumbudur',
        travelScope: 'Local',
        startDate: '2026-12-08',
        endDate: '2026-12-08',
        expenses: [
          {
            id: 'EXP4',
            date: '2026-12-08',
            category: 'cab_taxi',
            travelScope: 'Local',
            description: 'Client drop',
            claimedAmount: 250,
            paymentSource: 'personal',
            receipts: [],
            isAboveCap: false,
            excessAmount: 0,
            status: 'Active',
          },
        ],
      },
    ],
    siteAllowance: null,
    totalClaimed: 250,
    personalClaimed: 250,
    advanceClaimed: 0,
    totalApproved: 0,
    totalPaid: 0,
    outstandingPayable: 0,
    hasExcessClaims: false,
    isLateSubmission: false,
    createdAt: '2026-12-08T10:00:00.000Z',
    updatedAt: '2026-12-09T10:00:00.000Z',
  },
];

const sampleAdvances = [
  {
    id: 'ADV1',
    companyId: 'MSIR',
    employeeId: 'E1',
    employeeName: '=CMD|calc',
    department: 'Calibration',
    customerName: 'Ansell India',
    siteLocation: 'Erode Plant',
    issuedAmount: 5000,
    issuedDate: '2026-12-01',
    settlementDueDate: '2026-12-31',
    settlementPeriodDays: 30,
    issuedBy: 'ADMIN',
    unsettledExceptionFlag: false,
    expensesAdjustedAmount: 450.25,
    cashReturnedAmount: 0,
    excessReimbursedAmount: 0,
    shortfallDueAmount: 0,
    outstandingBalance: 4549.75,
    settlementStatus: 'Partially Settled',
    adjustments: [],
    cashReturns: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:00.000Z',
  },
  {
    id: 'ADV2',
    companyId: 'MSIR',
    employeeId: 'E2_UNASSIGNED',
    employeeName: 'Unassigned Staff',
    department: 'Mechanical',
    customerName: 'TVS Motors',
    siteLocation: 'Hosur',
    issuedAmount: 2000,
    issuedDate: '2026-11-10',
    settlementDueDate: '2026-11-25',
    settlementPeriodDays: 15,
    issuedBy: 'ADMIN',
    unsettledExceptionFlag: false,
    expensesAdjustedAmount: 2000,
    cashReturnedAmount: 0,
    excessReimbursedAmount: 0,
    shortfallDueAmount: 0,
    outstandingBalance: 0,
    settlementStatus: 'Closed',
    adjustments: [],
    cashReturns: [],
    createdAt: '2026-11-10T00:00:00.000Z',
    updatedAt: '2026-11-20T00:00:00.000Z',
  },
];

const samplePayments = [
  {
    id: 'PAY1',
    companyId: 'MSIR',
    claimId: 'C5_E1_2026-12',
    employeeId: 'E1',
    employeeName: '=CMD|calc',
    claimMonthKey: '2026-12',
    instalmentNumber: 1,
    amountPaid: 300,
    paymentDate: '2026-12-07',
    paymentMode: 'Bank Transfer',
    referenceNo: '-UTR12345', // Formula injection test vector
    remarks: 'First instalment',
    recordedBy: 'ADMIN',
    recordedAt: '2026-12-07T00:00:00.000Z',
  },
  {
    id: 'PAY2',
    companyId: 'MSIR',
    claimId: 'C5_E2_2026-11',
    employeeId: 'E2_UNASSIGNED',
    employeeName: 'Unassigned Staff',
    claimMonthKey: '2026-11',
    instalmentNumber: 1,
    amountPaid: 350,
    paymentDate: '2026-11-20',
    paymentMode: 'UPI',
    referenceNo: 'UPI-999',
    recordedBy: 'ADMIN',
    recordedAt: '2026-11-20T00:00:00.000Z',
  },
];

test('Track C5 Unit 1: Seven OOXML XLSX Reports — ZIP/XML integrity, accurate totals, formula-injection guard & empty datasets', () => {
  const adminScoped = claimsReports.scopeClaimsDataByRole({
    portalMode: 'admin',
    currentEmpId: 'ADMIN',
    assignedEmployeeIds: new Set(),
    claims: sampleClaims,
    advances: sampleAdvances,
    payments: samplePayments,
    siteAllowanceRuns: [],
  });

  const requiredTypes = [
    'monthly_expense_summary',
    'employee_wise_expense',
    'category_wise_expense',
    'claims_payment_report',
    'site_allowance_report',
    'employee_wise_advance_ledger',
    'month_wise_advance_ledger',
  ];

  const requiredZipParts = [
    '[Content_Types].xml',
    '_rels/.rels',
    'xl/workbook.xml',
    'xl/_rels/workbook.xml.rels',
    'xl/styles.xml',
    'xl/worksheets/sheet1.xml',
  ];

  for (const reportType of requiredTypes) {
    const { filename, bytes } = claimsReports.generateClaimsReportXlsxBytes({
      reportType,
      data: adminScoped,
      companyName: 'MSIR India',
      portalMode: 'admin',
      filters: claimsReports.DEFAULT_CLAIMS_FILTERS,
    });
    assert.ok(filename.endsWith('.xlsx'), `${reportType} filename must end with .xlsx`);
    // Authentic ZIP local file header PK\x03\x04
    assert.deepEqual(Array.from(bytes.subarray(0, 4)), [0x50, 0x4b, 0x03, 0x04]);
    const entries = parseZipFileEntries(bytes);
    for (const part of requiredZipParts) {
      assert.ok(entries.has(part), `${reportType} missing ZIP part ${part}`);
    }

    const sheetXml = entries.get('xl/worksheets/sheet1.xml');
    // Verify OOXML formula injection sanitization (`'` prefix before leading =, +, -, @)
    assert.equal(sheetXml.includes(`>=CMD`), false, `${reportType} leaked unescaped = formula`);
    assert.equal(sheetXml.includes(`>+Lunch`), false, `${reportType} leaked unescaped + formula`);
    assert.equal(sheetXml.includes(`>-UTR`), false, `${reportType} leaked unescaped - formula`);
    assert.equal(sheetXml.includes(`>@SUM`), false, `${reportType} leaked unescaped @ formula`);

    // Check report-specific totals in integer-paise exact XML values
    if (reportType === 'monthly_expense_summary') {
      // Total claimed = 640.25 + 400 + 250 = 1290.25; total paid = 650; total approved = 990.25
      assert.ok(sheetXml.includes('<v>1290.25</v>'));
      assert.ok(sheetXml.includes('<v>990.25</v>'));
      assert.ok(sheetXml.includes('<v>650</v>'));
      assert.ok(sheetXml.includes('&apos;=CMD|calc') === false); // Not in monthly summary, appears in employee-wise
    }
    if (reportType === 'employee_wise_expense') {
      assert.ok(sheetXml.includes('&apos;=CMD|calc'));
      assert.ok(sheetXml.includes('<v>890.25</v>')); // E1 total claimed = 640.25 + 250
      assert.ok(sheetXml.includes('<v>400</v>')); // E2 total claimed
    }
    if (reportType === 'category_wise_expense') {
      assert.ok(sheetXml.includes('&apos;@SUM(1+1)') === false); // Category report aggregates sums, description not raw
      assert.ok(sheetXml.includes('<v>1290.25</v>')); // Sum across categories = 450.25 + 90 + 100 + 400 + 250 = 1290.25
      assert.ok(sheetXml.includes('<v>50</v>')); // Excess total
    }
    if (reportType === 'claims_payment_report') {
      assert.ok(sheetXml.includes('&apos;-UTR12345'));
      assert.ok(sheetXml.includes('<v>650</v>')); // 300 + 350
    }
    if (reportType === 'site_allowance_report') {
      assert.ok(sheetXml.includes('<v>100</v>'));
      assert.ok(sheetXml.includes('2026-12-03, 2026-12-04'));
    }
    if (reportType === 'employee_wise_advance_ledger') {
      assert.ok(sheetXml.includes('<v>7000</v>')); // Issued: 5000 + 2000
      assert.ok(sheetXml.includes('<v>4549.75</v>')); // Outstanding balance
    }
    if (reportType === 'month_wise_advance_ledger') {
      assert.ok(sheetXml.includes('<v>7000</v>'));
      assert.ok(sheetXml.includes('<v>2450.25</v>')); // Adjusted total = 450.25 + 2000
    }

    // Empty dataset test: must still produce valid OOXML XLSX without errors
    const emptyRes = claimsReports.generateClaimsReportXlsxBytes({
      reportType,
      data: { claims: [], advances: [], payments: [], siteAllowanceRuns: [] },
      companyName: 'MSIR India',
      portalMode: 'employee',
      filters: claimsReports.DEFAULT_CLAIMS_FILTERS,
    });
    assert.deepEqual(Array.from(emptyRes.bytes.subarray(0, 4)), [0x50, 0x4b, 0x03, 0x04]);
    const emptySheet = parseZipFileEntries(emptyRes.bytes).get('xl/worksheets/sheet1.xml');
    assert.ok(emptySheet.includes('No matching records found for selected filters.'));
  }
});

test('Track C5 Unit 2: Role-based isolation, filters & accurate dashboard KPIs', () => {
  // Manager scoped to ONLY assigned E1 (excludes E2_UNASSIGNED)
  const mgrScoped = claimsReports.scopeClaimsDataByRole({
    portalMode: 'manager',
    currentEmpId: 'M1',
    assignedEmployeeIds: new Set(['e1']),
    claims: sampleClaims,
    advances: sampleAdvances,
    payments: samplePayments,
    siteAllowanceRuns: [],
  });
  assert.equal(mgrScoped.claims.length, 2);
  assert.equal(mgrScoped.claims.some((c) => c.employeeId === 'E2_UNASSIGNED'), false);
  assert.equal(mgrScoped.advances.length, 1);
  assert.equal(mgrScoped.payments.length, 1);

  // Even if Manager manually tries to filter employeeId='E2_UNASSIGNED', returns 0 records (never leaks unassigned!)
  const mgrSpoofFilter = claimsReports.filterScopedClaimsData(mgrScoped, {
    ...claimsReports.DEFAULT_CLAIMS_FILTERS,
    employeeId: 'E2_UNASSIGNED',
  });
  assert.equal(mgrSpoofFilter.claims.length, 0);
  assert.equal(mgrSpoofFilter.advances.length, 0);
  assert.equal(mgrSpoofFilter.payments.length, 0);

  // Employee scoped strictly to self (E2_UNASSIGNED)
  const empScoped = claimsReports.scopeClaimsDataByRole({
    portalMode: 'employee',
    currentEmpId: 'E2_UNASSIGNED',
    assignedEmployeeIds: new Set(),
    claims: sampleClaims,
    advances: sampleAdvances,
    payments: samplePayments,
    siteAllowanceRuns: [],
  });
  assert.equal(empScoped.claims.length, 1);
  assert.equal(empScoped.claims[0].id, 'C5_E2_2026-11');

  // Admin filters: Month, Date Range, Category, Claim Status, Payment Status, Site
  const adminScoped = claimsReports.scopeClaimsDataByRole({
    portalMode: 'admin',
    currentEmpId: 'ADMIN',
    assignedEmployeeIds: new Set(),
    claims: sampleClaims,
    advances: sampleAdvances,
    payments: samplePayments,
    siteAllowanceRuns: [],
  });

  const adminKpis = claimsReports.computeClaimsDashboardKpis(adminScoped);
  assert.equal(adminKpis.totalSubmittedCount, 3);
  assert.equal(adminKpis.pendingManagerCount, 1);
  assert.equal(adminKpis.approvedAmount, 990.25); // 640.25 + 350
  assert.equal(adminKpis.paidAmount, 650); // 300 + 350
  assert.equal(adminKpis.outstandingPaymentAmount, 340.25);
  assert.equal(adminKpis.advanceBalanceTotal, 4549.75); // Excludes closed ADV2 (0 anyway)
  assert.equal(adminKpis.siteAllowanceTotal, 100);
  assert.equal(adminKpis.siteAllowanceDaysCount, 2);

  // Category filter = 'cab_taxi'
  const byCat = claimsReports.filterScopedClaimsData(adminScoped, {
    ...claimsReports.DEFAULT_CLAIMS_FILTERS,
    category: 'cab_taxi',
  });
  assert.equal(byCat.claims.length, 1);
  assert.equal(byCat.claims[0].id, 'C5_E1_2026-12_PENDING');

  // Payment status filter = 'Pending Payment'
  const byPay = claimsReports.filterScopedClaimsData(adminScoped, {
    ...claimsReports.DEFAULT_CLAIMS_FILTERS,
    paymentStatus: 'Pending Payment',
  });
  assert.equal(byPay.claims.length, 1);
  assert.equal(byPay.claims[0].id, 'C5_E1_2026-12');

  // Site search = 'erode'
  const bySite = claimsReports.filterScopedClaimsData(adminScoped, {
    ...claimsReports.DEFAULT_CLAIMS_FILTERS,
    site: 'erode',
  });
  assert.equal(bySite.claims.length, 1);
  assert.equal(bySite.advances.length, 1);

  // Date range filter = '2026-12-07'..'2026-12-10'
  const byDate = claimsReports.filterScopedClaimsData(adminScoped, {
    ...claimsReports.DEFAULT_CLAIMS_FILTERS,
    fromDate: '2026-12-07',
    toDate: '2026-12-10',
  });
  assert.equal(byDate.claims.length, 1);
  assert.equal(byDate.claims[0].id, 'C5_E1_2026-12_PENDING');
  assert.equal(byDate.payments.length, 1); // PAY1 on 2026-12-07
});

test('Track C5 Unit 3: Manager mobile navigation exposes Team Claims & My Claims and temporary checklist removed', () => {
  const navConfigSrc = fs.readFileSync('src/config/navigation.ts', 'utf8');
  const mobileNavSrc = fs.readFileSync('src/components/navigation/MobileNav.tsx', 'utf8');
  assert.equal(mobileNavSrc.includes('getRoleMobileBarItems'), true);
  assert.equal(navConfigSrc.includes("'manager-claims'"), true);
  assert.equal(navConfigSrc.includes("'claims'"), true);
  assert.equal(navConfigSrc.includes('Team Claims'), true);
  assert.equal(navConfigSrc.includes('My Claims'), true);

  const portalSrc = fs.readFileSync('src/pages/ClaimsPortalPage.tsx', 'utf8');
  assert.equal(portalSrc.includes('Claims Module Integration Status'), false);
  assert.equal(portalSrc.includes('md:hidden space-y-3'), true);
});
