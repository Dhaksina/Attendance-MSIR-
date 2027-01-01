import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const { calculateAllEmployeesMonthlyAttendance } = jiti('../src/utils/monthlyAttendanceReport.ts');
const { computeEmployeeMonthCalendar } = jiti('../src/utils/employeeCalendarData.ts');
const { normalizeLeaveCategoryPolicyConfig } = jiti('../src/utils/leavePolicyEngine.ts');

test('Phase L5-A Stage 3 Unit: Custom unpaid reporting, sandwich UI/cancellation, policy flags, future badges, cutover readiness, and report wiring', () => {
  // 1. Custom unpaid leave classified consistently in both monthly reports and employee calendar
  const policy = {
    companyId: 'CO_L5A3',
    activeVersionId: 'v_1',
    effectiveFrom: '2026-01-01',
    leaveYearType: 'jan_dec',
    leaveYearStartMonth: 1,
    leaveYearStartDay: 1,
    sandwichLeaveEnabled: true,
    probationPolicy: {
      enabled: true,
      durationMonths: 3,
      blockPaidLeaveDuringProbation: true,
      roundingUnit: 0.5,
      roundingMode: 'half_up',
    },
    resignationPolicy: {
      settlementEnabled: true,
      excludeUnearnedAdvanceFromSettlement: true,
      flagExcessUsedForPayrollReview: true,
      requireAdminApproval: true,
    },
    categories: [
      normalizeLeaveCategoryPolicyConfig({
        code: 'SAB',
        name: 'Sabbatical',
        isPaid: false,
        annualEntitlement: 0,
      }),
    ],
  };

  const emp = {
    employeeId: 'EMP_CAL',
    fullName: 'Calendar Tester',
    department: 'Ops',
    designation: 'Lead',
    joiningDate: '2025-01-01',
    status: 'Active',
  };
  const unpaidLeave = {
    id: 'LR_CAL_SAB',
    employeeId: 'EMP_CAL',
    employeeName: 'Calendar Tester',
    category: 'Leave',
    categoryCode: 'SAB',
    leaveType: 'Sabbatical',
    fromDate: '2026-12-14',
    toDate: '2026-12-14',
    days: 1,
    reason: 'Sabbatical',
    status: 'Approved',
    appliedDate: '2026-12-10',
  };

  const batchSummaries = calculateAllEmployeesMonthlyAttendance({
    employees: [emp],
    year: 2026,
    month: 11,
    leaves: [unpaidLeave],
    regularizations: [],
    historicalRecords: [],
    systemDate: new Date('2026-12-20T12:00:00Z'),
    calendarPolicy: { timezone: 'Asia/Kolkata', weeklyOffDays: [0, 6], holidays: [] },
    leavePolicy: policy,
  });
  assert.equal(batchSummaries[0].approvedUnpaidLeaveDays, 1);
  assert.equal(batchSummaries[0].approvedPaidLeaveDays, 0);

  const calSummary = computeEmployeeMonthCalendar(
    emp,
    2026,
    11,
    [],
    [unpaidLeave],
    [],
    new Date('2026-12-20T12:00:00Z'),
    { timezone: 'Asia/Kolkata', weeklyOffDays: [0, 6], holidays: [] },
    [],
    policy
  );
  const dec14Cell = calSummary.cells.find((c) => c.dateStr === '2026-12-14');
  assert.equal(dec14Cell?.status, 'Leave');
  assert.match(String(dec14Cell?.subLabel || ''), /Sabbatical/i);

  // 2. LeaveManagementPage.tsx wiring: allowHalfDay, allowBackdated, sandwich calculation & cancellation dates
  const leavePageSrc = fs.readFileSync(path.resolve('src/pages/LeaveManagementPage.tsx'), 'utf8');
  assert.match(leavePageSrc, /calculateLeaveDaysAndDates/);
  assert.match(leavePageSrc, /allowHalfDayForSelected/);
  assert.match(leavePageSrc, /allowBackdatedForSelected/);
  assert.match(leavePageSrc, /min=\{!allowBackdatedForSelected \? todayStr : undefined\}/);
  assert.match(leavePageSrc, /Calculated Leave Days \(incl\. sandwich weekends\/holidays\):/);
  assert.match(leavePageSrc, /sandwichLeaveEnabled:\s*Boolean\(effectiveLeavePolicy\?\.sandwichLeaveEnabled\)/);

  // 3. LeavePolicySettingsPanel.tsx wiring: Active / Scheduled / Historical badges & locked Human Approval Required
  const policyPanelSrc = fs.readFileSync(
    path.resolve('src/components/settings/LeavePolicySettingsPanel.tsx'),
    'utf8'
  );
  assert.match(policyPanelSrc, /Human Approval Required/);
  assert.equal(/\['requiresApproval',\s*'Requires Approval'\]/.test(policyPanelSrc), false);
  assert.match(policyPanelSrc, /requiresApproval:\s*true/);
  assert.match(policyPanelSrc, /label="Active"/);
  assert.match(policyPanelSrc, /label="Scheduled"/);
  assert.match(policyPanelSrc, /label="Historical"/);

  // 4. LeaveCutoverReadinessSection.tsx: zero hardcoded 2027-01-01 or MSIR assumptions
  const cutoverSrc = fs.readFileSync(
    path.resolve('src/components/settings/LeaveCutoverReadinessSection.tsx'),
    'utf8'
  );
  assert.equal(cutoverSrc.includes('2027-01-01'), false);
  assert.equal(/\bMSIR\b/.test(cutoverSrc), false);
  assert.match(cutoverSrc, /defaultEffectiveFrom/);

  // 5. All 6 report / dashboard / calendar callers forward effectiveLeavePolicy
  const reportCallers = [
    'src/pages/AdminDashboardPage.tsx',
    'src/pages/DashboardPage.tsx',
    'src/pages/ManagerDashboardPage.tsx',
    'src/pages/MonthlyAttendanceReportPage.tsx',
    'src/pages/ReportsPage.tsx',
    'src/components/attendance/EmployeeMonthlyCalendarView.tsx',
  ];
  for (const relPath of reportCallers) {
    const src = fs.readFileSync(path.resolve(relPath), 'utf8');
    assert.match(src, /effectiveLeavePolicy/, `${relPath} must forward effectiveLeavePolicy`);
  }

  // 6. AdminApprovalsPage forwards req.isPaid to balance preview
  const approvalsSrc = fs.readFileSync(path.resolve('src/pages/AdminApprovalsPage.tsx'), 'utf8');
  assert.match(approvalsSrc, /isPaid:\s*req\.isPaid/);
  assert.match(approvalsSrc, /isPaid:\s*approvingLeave\.isPaid/);
});
