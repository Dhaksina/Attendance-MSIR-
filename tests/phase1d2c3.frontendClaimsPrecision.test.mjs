import test from 'node:test';
import assert from 'node:assert/strict';
import createJiti from 'jiti';

const jiti = createJiti(import.meta.url, { interopDefault: true });

const {
  getClaimTotalsPaise,
  getAdvanceTotalsPaise,
  getPaymentAmountPaise,
  getSiteAllowancePaise,
  inspectClaimsDataIntegrity,
  parseExactRupeeInputToPaise,
  syncClaimsSettingsMoneyFields,
} = jiti('../src/utils/claimsMoneyHelpers.ts');
const { evaluateClaimRulesAndTotals, getCategoryCapForEmployee } = jiti('../src/utils/claimsValidation.ts');
const { buildDefaultClaimsSettings } = jiti('../src/utils/claimsDefaults.ts');
const {
  CLAIMS_REPORT_CATALOG,
  buildClaimsReportSheets,
  computeClaimsDashboardKpis,
  DEFAULT_CLAIMS_FILTERS,
  generateClaimsReportXlsxBytes,
  scopeClaimsDataByRole,
} = jiti('../src/utils/claimsReports.ts');
const { claimsDbService } = jiti('../src/services/claimsDbService.ts');
const { recomputeClaimTotalsPaise } = jiti('../api/claims/_shared.ts');

test('Phase 1D.2c-3: Frontend Claims Financial Precision, Validation, Reports & Backend Parity', async (t) => {
  await t.test('1. Dual-read readers handle legacy-only, paise-only, matching, mismatch & corrupt safely', () => {
    const legacyOnly = {
      id: 'C1',
      claimMonthKey: '2026-12',
      totalClaimed: 125.5,
      personalClaimed: 75.5,
      advanceClaimed: 50,
      totalApproved: 125.5,
      totalPaid: 25.5,
      outstandingPayable: 100,
    };
    const t1 = getClaimTotalsPaise(legacyOnly);
    assert.equal(t1.totalClaimedPaise, 12550);
    assert.equal(t1.personalClaimedPaise, 7550);
    assert.equal(t1.advanceClaimedPaise, 5000);
    assert.equal(t1.outstandingPayablePaise, 10000);

    const paiseOnly = {
      id: 'C2',
      claimMonthKey: '2026-12',
      totalClaimedPaise: 25075,
      personalClaimedPaise: 25075,
      advanceClaimedPaise: 0,
      totalApprovedPaise: 25075,
      totalPaidPaise: 5075,
      outstandingPayablePaise: 20000,
    };
    const t2 = getClaimTotalsPaise(paiseOnly);
    assert.equal(t2.totalClaimedPaise, 25075);
    assert.equal(t2.outstandingPayablePaise, 20000);

    const mismatchAndCorrupt = {
      id: 'C3',
      claimMonthKey: '2026-12',
      totalClaimedPaise: 15000,
      totalClaimed: 100, // mismatch -> authoritative 15000
      personalClaimedPaise: 12.5, // corrupt non-integer -> safely 0
      advanceClaimed: 0,
      totalApprovedPaise: 15000,
      totalPaidPaise: 0,
      outstandingPayablePaise: 15000,
    };
    const t3 = getClaimTotalsPaise(mismatchAndCorrupt);
    assert.equal(t3.totalClaimedPaise, 15000);
    assert.equal(t3.personalClaimedPaise, 0);
    // Source object must NOT be mutated
    assert.equal(mismatchAndCorrupt.totalClaimed, 100);

    const settings = buildDefaultClaimsSettings('MSIR');
    const warnings = inspectClaimsDataIntegrity({
      settings,
      claims: [mismatchAndCorrupt],
      advances: [],
      payments: [],
      siteAllowanceRuns: [],
    });
    assert.ok(warnings.some((w) => w.includes('totalClaimedPaise')));
    assert.ok(warnings.some((w) => w.includes('Corrupt monetary field')));
  });

  await t.test('2. Exact monetary input validation & stale Claims Settings paise sync', () => {
    assert.equal(parseExactRupeeInputToPaise('123.45').ok, true);
    assert.equal(parseExactRupeeInputToPaise('123.45').paise, 12345);
    assert.equal(parseExactRupeeInputToPaise('12.345').ok, false);
    assert.equal(parseExactRupeeInputToPaise('-5').ok, false);
    assert.equal(parseExactRupeeInputToPaise('0', { allowZero: false }).ok, false);
    assert.equal(parseExactRupeeInputToPaise('0', { allowZero: true }).ok, true);

    // Stale *Paise in raw Firestore settings overwritten when admin edits rupee fields
    const normalized = claimsDbService._normalizeClaimsSettings('MSIR', {
      ownBikeRatePerKm: 4,
      ownBikeRatePerKmPaise: 450, // authoritative on read
      mealReceiptRequiredAbove: 350,
      mealReceiptRequiredAbovePaise: 40000,
    });
    assert.equal(normalized.ownBikeRatePerKm, 4.5);
    assert.equal(normalized.mealReceiptRequiredAbove, 400);

    // When admin edits settings, syncClaimsSettingsMoneyFields updates *Paise to match
    const edited = syncClaimsSettingsMoneyFields({
      ...normalized,
      ownBikeRatePerKm: 5.25,
      mealReceiptRequiredAbove: 375.5,
    });
    assert.equal(edited.ownBikeRatePerKmPaise, 525);
    assert.equal(edited.mealReceiptRequiredAbovePaise, 37550);
  });

  await t.test('3. Frontend/backend calculation parity: tiered fallback, meal threshold, settledViaAdvanceId & siteAllowance', () => {
    const settings = syncClaimsSettingsMoneyFields(buildDefaultClaimsSettings('MSIR'));

    // Tiered cap fallback for custom designation not in settings.designationCaps
    const mgrFallback = getCategoryCapForEmployee('meals', 'Local', 'Regional Manager', settings, 1);
    assert.equal(mgrFallback.hasCap, true);
    assert.equal(mgrFallback.capLimitPaise, 45000); // ₹450/day manager tier

    const visits = [
      {
        id: 'V1',
        customerName: 'Apex Industries',
        siteLocation: 'Chennai',
        travelScope: 'Local',
        startDate: '2026-12-10',
        endDate: '2026-12-10',
        expenses: [
          {
            id: 'E1',
            category: 'own_bike',
            date: '2026-12-10',
            kilometres: 12.5,
            claimedAmount: 0,
            paymentSource: 'personal',
            receipts: [],
          },
          {
            id: 'E2',
            category: 'meals',
            date: '2026-12-10',
            claimedAmount: 350,
            claimedPaise: 35000,
            paymentSource: 'personal',
            receipts: [], // ₹350.00 exactly <= ₹350.00 threshold -> no receipt needed
          },
          {
            id: 'E3',
            category: 'cab_taxi',
            date: '2026-12-10',
            claimedAmount: 200,
            claimedPaise: 20000,
            paymentSource: 'personal',
            settledViaAdvanceId: 'ADV-1', // settled via advance -> classified as advance!
            receipts: [{ id: 'R1', fileName: 'cab.pdf', mimeType: 'application/pdf', sizeBytes: 1000, storageUrl: 'https://example.com/cab.pdf', uploadedAt: '2026-12-10T00:00:00Z' }],
          },
        ],
      },
    ];

    const siteAllowance = {
      eligiblePresentDays: 2,
      eligibleDates: ['2026-12-10', '2026-12-11'],
      dailyRate: 50,
      dailyRatePaise: 5000,
      generatedAmount: 100,
      generatedPaise: 10000,
      approvedAmount: 100,
      approvedPaise: 10000,
      status: 'Generated',
    };

    const frontendEval = evaluateClaimRulesAndTotals(
      visits,
      'Regional Manager',
      settings,
      siteAllowance
    );
    assert.equal(frontendEval.validationErrors.length, 0);

    // 12.5 * ₹4 = ₹50 (5000p) + ₹350 (35000p) + ₹200 (20000p) + ₹100 SA (10000p) = ₹700 (70000p)
    assert.equal(frontendEval.totalClaimedPaise, 70000);
    assert.equal(frontendEval.personalClaimedPaise, 50000);
    assert.equal(frontendEval.advanceClaimedPaise, 20000);

    const backendTotals = recomputeClaimTotalsPaise(frontendEval.visits, siteAllowance);
    assert.equal(frontendEval.totalClaimedPaise, backendTotals.totalClaimedPaise);
    assert.equal(frontendEval.personalClaimedPaise, backendTotals.personalClaimedPaise);
    assert.equal(frontendEval.advanceClaimedPaise, backendTotals.advanceClaimedPaise);

    // Meal ₹350.01 without receipt MUST fail validation
    const overThreshold = evaluateClaimRulesAndTotals(
      [
        {
          ...visits[0],
          expenses: [{ id: 'E_OVER', category: 'meals', date: '2026-12-10', claimedAmount: 350.01, claimedPaise: 35001, paymentSource: 'personal', receipts: [] }],
        },
      ],
      'Regional Manager',
      settings
    );
    assert.ok(overThreshold.validationErrors.some((err) => err.includes('Meal receipts required')));
  });

  await t.test('4. Role-scoped KPIs & all 7 Excel reports use authoritative paise & generate valid OOXML XLSX', () => {
    const settings = buildDefaultClaimsSettings('MSIR');
    const claims = [
      {
        id: 'MSIR_EMP1_2026-12',
        companyId: 'MSIR',
        employeeId: 'EMP1',
        employeeName: 'Ajeeth',
        department: 'Lab',
        designation: 'Engineer',
        managerEmployeeId: 'MGR1',
        claimYear: 2026,
        claimMonth: 12,
        claimMonthKey: '2026-12',
        status: 'Partially Paid',
        currentVersion: 1,
        visits: [
          {
            id: 'V1',
            customerName: 'Apex',
            siteLocation: 'Chennai',
            travelScope: 'Local',
            startDate: '2026-12-05',
            endDate: '2026-12-05',
            expenses: [
              {
                id: 'E1',
                category: 'meals',
                date: '2026-12-05',
                claimedAmount: 100, // stale rupee
                claimedPaise: 15025, // authoritative paise
                paymentSource: 'personal',
                receipts: [],
              },
            ],
          },
        ],
        siteAllowance: {
          eligiblePresentDays: 1,
          eligibleDates: ['2026-12-05'],
          dailyRate: 50,
          dailyRatePaise: 5000,
          generatedAmount: 50,
          generatedPaise: 5000,
          approvedAmount: 50,
          approvedPaise: 5000,
          status: 'Generated',
        },
        totalClaimed: 150,
        totalClaimedPaise: 20025,
        personalClaimed: 150,
        personalClaimedPaise: 20025,
        advanceClaimed: 0,
        advanceClaimedPaise: 0,
        totalApproved: 150,
        totalApprovedPaise: 20025,
        totalPaid: 100,
        totalPaidPaise: 10025,
        outstandingPayable: 50,
        outstandingPayablePaise: 10000,
        hasExcessClaims: false,
        isLateSubmission: false,
        createdAt: '2026-12-06T00:00:00Z',
        updatedAt: '2026-12-06T00:00:00Z',
      },
      {
        id: 'MSIR_EMP2_2026-12',
        companyId: 'MSIR',
        employeeId: 'EMP2',
        employeeName: 'Other Emp',
        department: 'Lab',
        designation: 'Engineer',
        managerEmployeeId: 'MGR2',
        claimYear: 2026,
        claimMonth: 12,
        claimMonthKey: '2026-12',
        status: 'Submitted',
        currentVersion: 1,
        visits: [],
        siteAllowance: null,
        totalClaimed: 500,
        totalClaimedPaise: 50000,
        personalClaimed: 500,
        personalClaimedPaise: 50000,
        advanceClaimed: 0,
        advanceClaimedPaise: 0,
        totalApproved: 0,
        totalPaid: 0,
        outstandingPayable: 0,
        hasExcessClaims: false,
        isLateSubmission: false,
        createdAt: '2026-12-06T00:00:00Z',
        updatedAt: '2026-12-06T00:00:00Z',
      },
    ];

    const advances = [
      {
        id: 'ADV-1',
        companyId: 'MSIR',
        employeeId: 'EMP1',
        employeeName: 'Ajeeth',
        managerEmployeeId: 'MGR1',
        customerName: 'Apex',
        siteLocation: 'Chennai',
        issuedAmount: 500,
        issuedPaise: 50050,
        issuedDate: '2026-12-01',
        settlementDueDate: '2026-12-31',
        expensesAdjustedAmount: 100,
        expensesAdjustedPaise: 10050,
        cashReturnedAmount: 0,
        cashReturnedPaise: 0,
        excessReimbursedAmount: 0,
        excessReimbursedPaise: 0,
        shortfallDueAmount: 0,
        shortfallDuePaise: 0,
        outstandingBalance: 400,
        outstandingPaise: 40000,
        settlementStatus: 'Open',
        adjustments: [],
        cashReturns: [],
        createdAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-12-01T00:00:00Z',
      },
    ];

    const payments = [
      {
        id: 'PAY-1',
        companyId: 'MSIR',
        claimId: 'MSIR_EMP1_2026-12',
        employeeId: 'EMP1',
        employeeName: 'Ajeeth',
        claimMonthKey: '2026-12',
        instalmentNumber: 1,
        amountPaid: 100,
        amountPaidPaise: 10025,
        paymentDate: '2026-12-10',
        paymentMode: 'UPI',
        recordedBy: 'Admin',
        createdAt: '2026-12-10T00:00:00Z',
      },
    ];

    // Manager scope sees only EMP1
    const mgrBundle = scopeClaimsDataByRole({
      portalMode: 'manager',
      currentEmpId: 'MGR1',
      assignedEmployeeIds: new Set(['emp1']),
      claims,
      advances,
      payments,
      siteAllowanceRuns: [],
    });
    assert.equal(mgrBundle.claims.length, 1);

    const kpis = computeClaimsDashboardKpis(mgrBundle);
    assert.equal(kpis.totalClaimedAmount, 200.25);
    assert.equal(kpis.approvedAmount, 200.25);
    assert.equal(kpis.paidAmount, 100.25);
    assert.equal(kpis.outstandingPaymentAmount, 100);
    assert.equal(kpis.advanceBalanceTotal, 400);
    assert.equal(kpis.siteAllowanceTotal, 50);

    // Check advance & payment helpers directly
    assert.equal(getAdvanceTotalsPaise(advances[0]).issuedPaise, 50050);
    assert.equal(getPaymentAmountPaise(payments[0]), 10025);
    assert.equal(getSiteAllowancePaise(claims[0].siteAllowance).approvedPaise, 5000);

    // Verify all 7 Excel reports build with authoritative paise & valid OOXML ZIP signature
    assert.equal(CLAIMS_REPORT_CATALOG.length, 7);
    for (const meta of CLAIMS_REPORT_CATALOG) {
      const built = buildClaimsReportSheets({
        reportType: meta.id,
        data: mgrBundle,
        companyName: 'MSIR India',
        portalMode: 'manager',
        filters: DEFAULT_CLAIMS_FILTERS,
        settings,
      });
      assert.ok(built.sheets.length >= 1, `${meta.id} must produce at least 1 sheet`);
      const { bytes } = generateClaimsReportXlsxBytes({
        reportType: meta.id,
        data: mgrBundle,
        companyName: 'MSIR India',
        portalMode: 'manager',
        filters: DEFAULT_CLAIMS_FILTERS,
        settings,
      });
      assert.equal(bytes[0], 0x50); // 'P'
      assert.equal(bytes[1], 0x4b); // 'K'
    }
  });
});
