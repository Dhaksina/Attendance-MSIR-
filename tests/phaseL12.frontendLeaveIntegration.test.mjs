import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const { resolveLeaveCategoryBalancePreview } = jiti('../src/utils/leavePolicyEngine.ts');

test('Phase L1.2 Unit 1: resolveLeaveCategoryBalancePreview handles custom categories, half-day SL/EL, LOP, and reserved pending leaves', () => {
  const empBalances = {
    casualLeave: { available: 1, total: 2, used: 1 },
    sickLeave: { available: 1.5, total: 2, used: 0.5 },
    earnedLeave: { available: 4, total: 4, used: 0 },
    permissionsRemaining: 2,
    permissionsTotal: 2,
    categories: {
      CL: { categoryName: 'Casual Leave', available: 1, pendingReserved: 0 },
      SL: { categoryName: 'Sick Leave', available: 1.5, pendingReserved: 0.5 },
      EL: { categoryName: 'Earned Leave', available: 4, pendingReserved: 0 },
      STUDY: { categoryName: 'Study Leave', available: 1, pendingReserved: 1 },
    },
  };

  const policy = {
    companyId: 'CO1',
    activeVersionId: 'V1',
    effectiveFrom: '2026-01-01',
    leaveYearType: 'apr_mar',
    leaveYearStartMonth: 4,
    leaveYearStartDay: 1,
    sandwichLeaveEnabled: false,
    probationPolicy: { enabled: true, durationMonths: 6, blockPaidLeaveDuringProbation: true, roundingUnit: 0.5, roundingMode: 'half_up' },
    resignationPolicy: { settlementEnabled: true, excludeUnearnedAdvanceFromSettlement: true, flagExcessUsedForPayrollReview: true, requireAdminApproval: true },
    categories: [
      { code: 'CL', name: 'Casual Leave', enabled: true, isPaid: true, annualEntitlement: 8 },
      { code: 'SL', name: 'Sick Leave', enabled: true, isPaid: true, annualEntitlement: 8 },
      { code: 'EL', name: 'Earned Leave', enabled: true, isPaid: true, annualEntitlement: 12 },
      { code: 'STUDY', name: 'Study Leave', enabled: true, isPaid: true, annualEntitlement: 4 },
    ],
  };

  // 1. LOP & Maternity never map to casualLeave
  const lopPrev = resolveLeaveCategoryBalancePreview({
    leaveType: 'Unpaid Leave (LOP)',
    days: 2,
    status: 'Pending',
    empBalances,
    effectivePolicy: policy,
  });
  assert.equal(lopPrev.isQuotaTracked, false);
  assert.equal(lopPrev.isSufficient, true);

  const matPrev = resolveLeaveCategoryBalancePreview({
    leaveType: 'Maternity/Paternity',
    days: 5,
    status: 'Pending',
    empBalances,
    effectivePolicy: policy,
  });
  assert.equal(matPrev.isQuotaTracked, false);
  assert.equal(matPrev.isSufficient, true);

  // 2. Half-day SL maps to SL (not CL)
  const halfSlPrev = resolveLeaveCategoryBalancePreview({
    leaveType: 'Sick Leave (Half Day)',
    categoryCode: 'SL',
    policyVersionId: 'V1',
    leaveYearKey: 'FY2026-27',
    days: 0.5,
    status: 'Pending',
    empBalances,
    effectivePolicy: policy,
  });
  assert.equal(halfSlPrev.categoryCode, 'SL');
  assert.equal(halfSlPrev.isQuotaTracked, true);
  assert.equal(halfSlPrev.available, 1.5);
  assert.equal(halfSlPrev.afterApproval, 1.5);
  assert.equal(halfSlPrev.isSufficient, true);

  // 3. Custom category STUDY with 1d already reserved (available = 1)
  const studyPrev = resolveLeaveCategoryBalancePreview({
    leaveType: 'Study Leave',
    categoryCode: 'STUDY',
    policyVersionId: 'V1',
    leaveYearKey: 'FY2026-27',
    days: 1,
    status: 'Pending',
    empBalances,
    effectivePolicy: policy,
  });
  assert.equal(studyPrev.categoryCode, 'STUDY');
  assert.equal(studyPrev.categoryName, 'Study Leave');
  assert.equal(studyPrev.isSufficient, true);
});

test('Phase L1.2 Unit 2: Frontend integration wiring for zero-balance, ledger, half-day, manager/admin previews & reports LOP', () => {
  const ctxSrc = fs.readFileSync(new URL('../src/context/AttendanceContext.tsx', import.meta.url), 'utf8');
  assert.ok(ctxSrc.includes('effectiveLeavePolicy'), 'AttendanceContext should expose effectiveLeavePolicy');
  assert.ok(ctxSrc.includes('leaveLedger'), 'AttendanceContext should expose leaveLedger');
  assert.ok(ctxSrc.includes('ZERO_BALANCES'), 'AttendanceContext should return ZERO_BALANCES when policy is active');

  const leavePageSrc = fs.readFileSync(new URL('../src/pages/LeaveManagementPage.tsx', import.meta.url), 'utf8');
  assert.ok(leavePageSrc.includes('Apply as Half Day (0.5 Day)'), 'LeaveManagementPage should support half-day toggle');
  assert.ok(leavePageSrc.includes('Leave Balance Ledger'), 'LeaveManagementPage should render Leave Balance Ledger');
  assert.ok(leavePageSrc.includes('Probation Period Active'), 'LeaveManagementPage should display probation notice');
  assert.ok(leavePageSrc.includes('bal.total > 0'), 'LeaveManagementPage should guard progress bar against NaN%');
  assert.ok(leavePageSrc.includes('myLeaveRequests.length'), 'LeaveManagementPage should display myLeaveRequests.length');

  const mgrSrc = fs.readFileSync(new URL('../src/pages/ManagerDashboardPage.tsx', import.meta.url), 'utf8');
  assert.ok(mgrSrc.includes('empBalances.categories'), 'ManagerDashboardPage should render policy categories');

  const admSrc = fs.readFileSync(new URL('../src/pages/AdminApprovalsPage.tsx', import.meta.url), 'utf8');
  assert.ok(admSrc.includes('resolveLeaveCategoryBalancePreview'), 'AdminApprovalsPage should use resolveLeaveCategoryBalancePreview');

  const repSrc = fs.readFileSync(new URL('../src/pages/ReportsPage.tsx', import.meta.url), 'utf8');
  assert.ok(repSrc.includes('s.halfDays'), 'ReportsPage Leave Summary should include halfDays');
  assert.ok(!repSrc.includes('text-rose-600 font-bold">\n                      {s.daysAbsent}'), 'ReportsPage table should use lossOfPayDays');
});
