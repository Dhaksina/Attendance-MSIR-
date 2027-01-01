import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const jiti = require('jiti')(import.meta.url, { interopDefault: true });

const {
  getCompOffDisplayState,
  summarizeCompOffCreditsWithPendingPayout,
} = jiti('../src/utils/compOffHelpers.ts');

function readRepoFile(relPath) {
  return fs.readFileSync(path.join(process.cwd(), relPath), 'utf8');
}

test('L5-C Stage 3 Unit (E-1): getCompOffDisplayState and summarizeCompOffCredits separate past-month Pending Payout from current-month Available', () => {
  const pastAvail = getCompOffDisplayState(
    { id: 'C1', earnedDate: '2026-11-15', status: 'Available' },
    '2026-12'
  );
  assert.equal(pastAvail.label, 'Pending Payout');
  assert.equal(pastAvail.isLeaveUsable, false);
  assert.equal(pastAvail.isPendingPayout, true);

  const curAvail = getCompOffDisplayState(
    { id: 'C2', earnedDate: '2026-12-06', status: 'Available' },
    '2026-12'
  );
  assert.equal(curAvail.label, 'Available');
  assert.equal(curAvail.isLeaveUsable, true);
  assert.equal(curAvail.isPendingPayout, false);

  const paid = getCompOffDisplayState(
    { id: 'C3', earnedDate: '2026-10-10', status: 'Paid' },
    '2026-12'
  );
  assert.equal(paid.label, 'Paid Out');

  const summary = summarizeCompOffCreditsWithPendingPayout(
    [
      { id: 'C1', earnedDate: '2026-11-15', status: 'Available' },
      { id: 'C2', earnedDate: '2026-12-06', status: 'Available' },
      { id: 'C3', earnedDate: '2026-10-10', status: 'Paid' },
      { id: 'C4', earnedDate: '2026-12-01', status: 'Used' },
    ],
    '2026-12'
  );
  assert.equal(summary.available, 1);
  assert.equal(summary.pendingPayout, 1);
  assert.equal(summary.paidOut, 1);
  assert.equal(summary.used, 1);
  assert.equal(summary.earned, 4);
});

test('L5-C Stage 3 Unit (S1 UI): LeaveGovernanceTab & authApi wire scheduler status, Dry-Run label, and extended status tones', () => {
  const authApi = readRepoFile('src/services/authApi.ts');
  assert.ok(authApi.includes('getSaasLeaveSchedulerStatusApi'));
  assert.ok(authApi.includes('action=get_leave_scheduler_status'));

  const tab = readRepoFile('src/components/saas/LeaveGovernanceTab.tsx');
  assert.ok(tab.includes('getSaasLeaveSchedulerStatusApi'));
  assert.ok(tab.includes('Global Leave Credit Scheduler Sweeps'));
  assert.ok(tab.includes('Dry-Run Only'));
  assert.ok(tab.includes("case 'paused_for_continuation':"));
  assert.ok(tab.includes("case 'RollingBack':"));
  assert.ok(tab.includes("case 'Partial':"));
});

test('L5-C Stage 3 Unit (E-1..E-4 & F-1..F-3): Comp Off, Approval Previews, and Mobile 390x844 parity', () => {
  const leavePage = readRepoFile('src/pages/LeaveManagementPage.tsx');
  assert.ok(leavePage.includes('getCompOffDisplayState'));
  assert.ok(leavePage.includes('max-h-[90vh] overflow-y-auto'));
  assert.ok(leavePage.includes('probationEndDate'));
  assert.ok(leavePage.includes('fromDate || todayStr'));

  const adminApprovals = readRepoFile('src/pages/AdminApprovalsPage.tsx');
  assert.ok(adminApprovals.includes('getCompOffDisplayState'));
  assert.ok(adminApprovals.includes('isCompOffCreditEligibleForLeave'));
  assert.ok(adminApprovals.includes('preview.wasReservedOnSubmit'));
  assert.ok(adminApprovals.includes('Available (Excl. Reserved)'));
  assert.ok(adminApprovals.includes('flex-wrap items-center gap-3'));

  const managerDash = readRepoFile('src/pages/ManagerDashboardPage.tsx');
  assert.ok(managerDash.includes('getCompOffDisplayState'));
  assert.ok(managerDash.includes('resolveLeaveCategoryBalancePreview'));
  assert.ok(managerDash.includes('isCompOffCreditEligibleForLeave'));
  assert.ok(managerDash.includes('flex-wrap items-center gap-2.5'));

  const empCal = readRepoFile('src/components/attendance/EmployeeMonthlyCalendarView.tsx');
  assert.ok(empCal.includes('getCompOffDisplayState'));
  assert.ok(empCal.includes('Pending Payout'));

  const empMgmt = readRepoFile('src/pages/EmployeeManagementPage.tsx');
  const mobileSection = empMgmt.slice(empMgmt.indexOf('md:hidden'), empMgmt.indexOf('hidden md:block'));
  assert.ok(mobileSection.includes('handleSelectAll'));
  assert.ok(mobileSection.includes('setSelectedLocationEmployee(emp)'));
  assert.ok(mobileSection.includes('toggleEmployeeGeofence(emp.id)'));
  assert.ok(mobileSection.includes('handleResetTempPassword(emp)'));
  assert.ok(mobileSection.includes('setDeleteTarget(emp)'));
  assert.ok(mobileSection.includes('GPS Captured'));
});
