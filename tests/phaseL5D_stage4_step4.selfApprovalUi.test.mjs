import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });
const { isSelfApprovalRequest } = jiti('../src/utils/selfApproval.ts');

const ROOT = process.cwd();
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('L5-D.4 Step 4: isSelfApprovalRequest handles case-insensitive trimmed IDs and non-self requests', () => {
  assert.equal(isSelfApprovalRequest('emp_101', ' EMP_101 '), true);
  assert.equal(isSelfApprovalRequest('ADM_01', 'adm_01'), true);
  assert.equal(isSelfApprovalRequest('EMP_102', 'EMP_101'), false);
  assert.equal(isSelfApprovalRequest('', 'EMP_101'), false);
  assert.equal(isSelfApprovalRequest('EMP_101', null), false);
  assert.equal(isSelfApprovalRequest(undefined, undefined), false);
});

test('L5-D.4 Step 4: AdminApprovalsPage enforces Self-approval restricted across Leaves, Cancellations, Regularizations, Overtime & Comp Off', () => {
  const src = read('src/pages/AdminApprovalsPage.tsx');
  assert.ok(src.includes("from '../utils/selfApproval'"));
  // Handler guards
  assert.ok(src.includes('isSelfApprovalRequest(cancelReviewModal.req.employeeId, user?.employeeId)'));
  assert.ok(src.includes('isSelfApprovalRequest(targetReg.employeeId, user?.employeeId)'));
  assert.ok(src.includes('isSelfApprovalRequest(req.employeeId, user?.employeeId)'));
  // UI checks across all 5 AdminApprovalsPage categories
  assert.ok(src.includes('isSelfApprovalRequest(item.employeeId, user?.employeeId)'));
  assert.ok(src.includes('isSelfApprovalRequest(ot.employeeId, user?.employeeId)'));
  assert.ok(src.includes('isSelfApprovalRequest(rec.employeeId, user?.employeeId)'));
  const badgeMatches = src.match(/Self-approval restricted/g) || [];
  assert.ok(badgeMatches.length >= 5, `Expected >=5 Self-approval restricted badges in AdminApprovalsPage, found ${badgeMatches.length}`);
});

test('L5-D.4 Step 4: ManagerDashboardPage enforces Self-approval restricted across Leaves, Cancellations, Regularizations, Overtime & Sunday Work', () => {
  const src = read('src/pages/ManagerDashboardPage.tsx');
  assert.ok(src.includes("from '../utils/selfApproval'"));
  assert.ok(src.includes('isSelfApprovalRequest(item?.employeeId, user?.employeeId)'));
  assert.ok(src.includes('isSelfApprovalRequest(req.employeeId, user?.employeeId)'));
  assert.ok(src.includes('isSelfApprovalRequest(ot.employeeId, user?.employeeId)'));
  assert.ok(src.includes('isSelfApprovalRequest(cand.employeeId, user?.employeeId)'));
  assert.ok(src.includes('isSelfApprovalRequest(item.employeeId, user?.employeeId)'));
  const badgeMatches = src.match(/Self-approval restricted/g) || [];
  assert.ok(badgeMatches.length >= 4, `Expected >=4 Self-approval restricted badges in ManagerDashboardPage, found ${badgeMatches.length}`);
});

test('L5-D.4 Step 4: LeaveSettlementProposalsSection enforces Self-approval restricted for own settlement proposals', () => {
  const src = read('src/components/settings/LeaveSettlementProposalsSection.tsx');
  assert.ok(src.includes("from '../../utils/selfApproval'"));
  assert.ok(src.includes('isSelfApprovalRequest(p.employeeId, user?.employeeId)'));
  assert.ok(src.includes('isPending && isSelf'));
  assert.ok(src.includes('isPending && !isSelf'));
  assert.ok(src.includes('Self-approval restricted'));
});

test('L5-D.4 Step 4 Remediation: AdminDashboardPage enforces Self-approval restricted on regularization widget', () => {
  const src = read('src/pages/AdminDashboardPage.tsx');
  assert.ok(src.includes("from '../utils/selfApproval'"));
  assert.ok(src.includes('isSelfApprovalRequest(targetReg.employeeId, user?.employeeId)'));
  assert.ok(src.includes('isSelfApprovalRequest(item.employeeId, user?.employeeId)'));
  assert.ok(src.includes('Self-approval restricted'));
});

test('L5-D.4 Step 4 Remediation: LeavePolicySettingsPanel.hydrateLeavePolicyDraft handles missing, valid, and partial settlement objects safely', async () => {
  const ts = (await import('typescript')).default;
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const src = read('src/components/settings/LeavePolicySettingsPanel.tsx');
  const fnStart = src.indexOf('export function hydrateLeavePolicyDraft(');
  const fnEnd = src.indexOf('\nfunction createDefaultDraftPolicy(', fnStart);
  assert.ok(fnStart !== -1 && fnEnd !== -1);
  const snippet = ts.transpileModule(src.slice(fnStart, fnEnd), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', snippet)(req, mod, mod.exports);
  const { hydrateLeavePolicyDraft } = mod.exports;

  // 1. Missing resignationPolicy & probationPolicy -> must NOT silently enable settlement
  const missingRes = hydrateLeavePolicyDraft({ companyId: 'C1', activeVersionId: 'v1', categories: [] }, []);
  assert.equal(missingRes.resignationPolicy.settlementEnabled, false);
  assert.equal(missingRes.resignationPolicy.excludeUnearnedAdvanceFromSettlement, true);
  assert.equal(missingRes.resignationPolicy.flagExcessUsedForPayrollReview, true);
  assert.equal(missingRes.resignationPolicy.requireAdminApproval, true);
  assert.equal(missingRes.probationPolicy.enabled, false);

  // 2. Valid resignationPolicy with settlementEnabled: true -> preserved
  const validRes = hydrateLeavePolicyDraft(
    {
      companyId: 'C1',
      activeVersionId: 'v1',
      resignationPolicy: {
        settlementEnabled: true,
        excludeUnearnedAdvanceFromSettlement: false,
        flagExcessUsedForPayrollReview: true,
        requireAdminApproval: true,
      },
      categories: [],
    },
    []
  );
  assert.equal(validRes.resignationPolicy.settlementEnabled, true);
  assert.equal(validRes.resignationPolicy.excludeUnearnedAdvanceFromSettlement, false);

  // 3. Partially populated resignationPolicy -> settlementEnabled stays false, explicit false preserved
  const partialRes = hydrateLeavePolicyDraft(
    {
      companyId: 'C1',
      activeVersionId: 'v1',
      resignationPolicy: { excludeUnearnedAdvanceFromSettlement: false },
      categories: [],
    },
    []
  );
  assert.equal(partialRes.resignationPolicy.settlementEnabled, false);
  assert.equal(partialRes.resignationPolicy.excludeUnearnedAdvanceFromSettlement, false);
  assert.equal(partialRes.resignationPolicy.flagExcessUsedForPayrollReview, true);
});
