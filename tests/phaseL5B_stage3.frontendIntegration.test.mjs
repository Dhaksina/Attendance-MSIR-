import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();

function readSrc(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

test('Phase L5-B.4 Stage 3 Unit: authApi, Manager/Admin queues, mandatory rejection remarks, Admin Leave Ops, Payroll Export, Settlement Resume & Super Admin isolation', () => {
  const authApi = readSrc('src/services/authApi.ts');
  const managerPage = readSrc('src/pages/ManagerDashboardPage.tsx');
  const adminApprovals = readSrc('src/pages/AdminApprovalsPage.tsx');
  const adminOps = readSrc('src/components/settings/LeaveAdminOpsSection.tsx');
  const payrollExport = readSrc('src/components/settings/PayrollExportSection.tsx');
  const settlementSec = readSrc('src/components/settings/LeaveSettlementProposalsSection.tsx');
  const policyPanel = readSrc('src/components/settings/LeavePolicySettingsPanel.tsx');

  // 1. authApi Stage 3 endpoints
  for (const fn of [
    'fetchLeaveQueuesApi',
    'fetchAdminLeaveBalancesApi',
    'fetchAdminLeaveLedgerApi',
    'applyManualLeaveAdjustmentApi',
    'reverseManualLeaveAdjustmentApi',
    'fetchPayrollExportBatchesApi',
    'fetchPayrollExportBatchDetailApi',
    'createPayrollExportBatchApi',
  ]) {
    assert.match(authApi, new RegExp(`export async function ${fn}\\(`), `authApi must export ${fn}`);
  }
  assert.match(authApi, /op:\s*'leave-queues'/);
  assert.match(authApi, /op:\s*'leave-admin-ops'/);
  assert.match(authApi, /op:\s*'payroll-export'/);
  assert.match(authApi, /runsLimit/);
  assert.match(authApi, /runsCursor/);

  // 2. Manager & Admin approval queues integrate server-side leave-queues (>62d) + pagination
  for (const [name, src] of [
    ['ManagerDashboardPage', managerPage],
    ['AdminApprovalsPage', adminApprovals],
  ]) {
    assert.match(src, /fetchLeaveQueuesApi/, `${name} must call fetchLeaveQueuesApi`);
    assert.match(src, /view:\s*'pending_cancellations'/, `${name} must query pending_cancellations`);
    assert.match(src, /Load More Cancellations/, `${name} must support bounded cancellation pagination`);
    assert.match(src, /trimmedRemarks\.length < 2|trimmedRemark\.length < 2|trimmed\.length < 2/, `${name} must enforce >=2 char rejection remarks`);
    assert.match(src, /maxLength=\{400\}/, `${name} must enforce 400-char rejection limit`);
    assert.doesNotMatch(src, /'Rejected by Manager'|'Rejected by Company Admin'/, `${name} must not hardcode silent overtime rejection remarks`);
    assert.doesNotMatch(src, /'Rejected by Reporting Manager'/, `${name} must not silently fallback on blank rejection remarks`);
  }

  // 3. Company Admin Leave Ops & Payroll Export UI (Admin-only, data-only, duplicate prevention)
  assert.match(adminOps, /if \(role !== 'admin'\)[\s\S]*return null/);
  assert.match(adminOps, /fetchAdminLeaveBalancesApi/);
  assert.match(adminOps, /fetchAdminLeaveLedgerApi/);
  assert.match(adminOps, /applyManualLeaveAdjustmentApi/);
  assert.match(adminOps, /reverseManualLeaveAdjustmentApi/);
  assert.match(adminOps, /Load More Balances/);
  assert.match(adminOps, /Load More Ledger Entries/);

  assert.match(payrollExport, /if \(role !== 'admin'\)[\s\S]*return null/);
  assert.match(payrollExport, /createPayrollExportBatchApi/);
  assert.match(payrollExport, /fetchPayrollExportBatchesApi/);
  assert.match(payrollExport, /fetchPayrollExportBatchDetailApi/);
  assert.match(payrollExport, /if \(creating\) return;/);
  assert.match(payrollExport, /zero payment execution/i);

  // 4. Settlement paused run pagination & resume controls
  assert.match(settlementSec, /paused_for_continuation/);
  assert.match(settlementSec, /Resume Run/);
  assert.match(settlementSec, /Load More Settlement Runs/);
  assert.match(settlementSec, /Load More Proposals/);

  // 5. Mounted in LeavePolicySettingsPanel & Super Admin isolation preserved
  assert.match(policyPanel, /<LeaveAdminOpsSection \/>/);
  assert.match(policyPanel, /<PayrollExportSection \/>/);
  const saGovTab = readSrc('src/components/saas/LeaveGovernanceTab.tsx');
  assert.doesNotMatch(saGovTab, /leave-admin-ops|payroll-export|leave-queues/);
});
