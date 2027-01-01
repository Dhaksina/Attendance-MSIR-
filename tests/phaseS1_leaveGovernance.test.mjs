import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const { getAdminDb } = jiti('../api/_lib/firebaseAdmin.ts');
const saasHandler = jiti('../api/saas/index.ts').default;

const hasIsolatedEmulator =
  process.env.FIRESTORE_EMULATOR_HOST === '127.0.0.1:38080' &&
  process.env.FIREBASE_AUTH_EMULATOR_HOST === '127.0.0.1:39099';

const AUTH_EMU = 'http://127.0.0.1:39099';
const API_KEY = 'fake-api-key';

async function createAuthUser(email, customClaims, password = 'Password123!') {
  const res = await fetch(`${AUTH_EMU}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=${API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  const data = await res.json();
  assert.ok(data.localId, `signUp failed: ${JSON.stringify(data)}`);

  const { getAdminAuth } = jiti('../api/_lib/firebaseAdmin.ts');
  await getAdminAuth().setCustomUserClaims(data.localId, customClaims);

  const signInRes = await fetch(`${AUTH_EMU}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  const signInData = await signInRes.json();
  assert.ok(signInData.idToken, `signIn failed: ${JSON.stringify(signInData)}`);
  return { localId: data.localId, idToken: signInData.idToken };
}

async function callSaas(method, token, query = {}, body = {}) {
  let status = 0;
  let payload = null;
  await saasHandler(
    {
      method,
      url: `/api/saas?${new URLSearchParams(query).toString()}`,
      query,
      headers: token ? { authorization: `Bearer ${token}` } : {},
      body,
    },
    {
      setHeader() {
        return this;
      },
      status(c) {
        status = c;
        return this;
      },
      send(raw) {
        payload = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return this;
      },
      json(p) {
        payload = p;
        return this;
      },
    }
  );
  return { status, payload };
}

test(
  'Phase S1-A Emulator: Super Admin read-only leave governance, RBAC, strict PII exclusion, GET-only, and pagination',
  { skip: !hasIsolatedEmulator },
  async () => {
    const db = getAdminDb();

    const [saUser, admUser, mgrUser, empUser] = await Promise.all([
      createAuthUser('s1_sa@test.com', { role: 'super_admin', superAdminId: 'SA_S1', authVersion: 1 }),
      createAuthUser('s1_adm@test.com', { companyId: 'C_S1_A', employeeId: 'ADM_S1', role: 'admin', authVersion: 1 }),
      createAuthUser('s1_mgr@test.com', { companyId: 'C_S1_A', employeeId: 'MGR_S1', role: 'manager', authVersion: 1 }),
      createAuthUser('s1_emp@test.com', { companyId: 'C_S1_A', employeeId: 'EMP_S1', role: 'employee', authVersion: 1 }),
    ]);

    await db.doc('sys_super_admins/SA_S1').set({
      superAdminId: 'SA_S1',
      role: 'super_admin',
      status: 'Active',
      authUid: saUser.localId,
      authVersion: 1,
    });

    // Seed 3 companies: C_S1_A (configured + healthy), C_S1_B (partial failure + proposals + PII traps), C_S1_C (empty/missing policy)
    await Promise.all([
      db.doc('companies/C_S1_A').set({ id: 'C_S1_A', name: 'Alpha S1 Corp', status: 'Active' }),
      db.doc('companies/C_S1_A/settings/leave_policy').set({
        activeVersionId: 'v_s1_a',
        effectiveFrom: '2026-01-01',
        leaveYearType: 'apr_mar',
        categories: [
          { code: 'CL', name: 'Casual Leave', enabled: true, isCustom: false },
          { code: 'STUDY', name: 'Study Leave', enabled: true, isCustom: true },
          { code: 'DISABLED', name: 'Hidden Leave', enabled: false, isCustom: true },
        ],
      }),
      db.doc('companies/C_S1_A/leave_credit_runs/RUN_A_1').set({
        status: 'completed',
        periodKey: 'FY2026-27-Q3',
        leaveYearKey: 'FY2026-27',
        processedCount: 15,
        creditedCount: 15,
        skippedCount: 0,
        failedCount: 0,
        startedAt: '2026-10-01T00:00:00.000Z',
        finishedAt: '2026-10-01T00:01:00.000Z',
      }),
      db.doc('companies/C_S1_B').set({ id: 'C_S1_B', name: 'Beta S1 Corp', status: 'Active' }),
      db.doc('companies/C_S1_B/settings/leave_policy').set({
        activeVersionId: 'v_s1_b',
        effectiveFrom: '2026-04-01',
        leaveYearType: 'jan_dec',
        categories: [{ code: 'CL', name: 'Casual Leave', enabled: true, isCustom: false }],
      }),
      db.doc('companies/C_S1_B/leave_credit_runs/RUN_B_1').set({
        status: 'partial_failure',
        periodKey: 'CY2026-Q4',
        leaveYearKey: 'CY2026',
        processedCount: 10,
        creditedCount: 9,
        skippedCount: 0,
        failedCount: 1,
        failedEmployeeIds: ['EMP_SECRET_1'],
        startedAt: '2026-10-01T00:00:00.000Z',
      }),
      db.doc('companies/C_S1_B/leave_migration_runs/MIG_B_1').set({
        strategy: 'OPTION_A_CLEAN_CUTOVER',
        status: 'Blocked_NeedsReconciliation',
        effectiveFrom: '2027-01-01',
        processedCount: 9,
        skippedCount: 0,
        blockedCount: 1,
        affectedEmployees: ['EMP_SECRET_2'],
        blockedEmployees: [{ employeeId: 'EMP_SECRET_3', reason: 'Secret block reason' }],
        createdAt: '2026-12-01T00:00:00.000Z',
      }),
      db.doc('companies/C_S1_B/leave_settlement_proposals/SETTLE_CY2026-Q4_EMP_SECRET_1_CL').set({
        companyId: 'C_S1_B',
        employeeId: 'EMP_SECRET_1',
        employeeName: 'Alice Secret',
        categoryCode: 'CL',
        status: 'Pending_Admin',
        periodKey: 'CY2026-Q4',
      }),
      db.doc('companies/C_S1_B/employees/EMP_SECRET_1').set({
        companyId: 'C_S1_B',
        employeeId: 'EMP_SECRET_1',
        name: 'Alice Secret',
        role: 'employee',
        status: 'Active',
      }),
      db.doc('companies/C_S1_B/leave_requests/LR_SECRET_1').set({
        companyId: 'C_S1_B',
        employeeId: 'EMP_SECRET_1',
        employeeName: 'Alice Secret',
        reason: 'Secret leave reason',
        attachmentPath: 'companies/C_S1_B/leaves/EMP_SECRET_1/LR_SECRET_1/secret.pdf',
        status: 'Approved',
      }),
      db.doc('companies/C_S1_B/leave_balances/EMP_SECRET_1').set({
        companyId: 'C_S1_B',
        employeeId: 'EMP_SECRET_1',
        casualLeave: { available: 5, total: 10, used: 5 },
      }),
      db.doc('companies/C_S1_B/leave_ledger/TX_SECRET_1').set({
        companyId: 'C_S1_B',
        employeeId: 'EMP_SECRET_1',
        categoryCode: 'CL',
        actorEmployeeId: 'ADM_SECRET',
        targetId: 'EMP_SECRET_1',
        daysDelta: 5,
      }),
      db.doc('companies/C_S1_C').set({ id: 'C_S1_C', name: 'Gamma S1 Corp', status: 'Active' }),
    ]);

    // 1. Authorization checks: Unauthenticated -> 401; Admin/Manager/Employee -> 403
    assert.equal((await callSaas('GET', null, { action: 'get_leave_governance' })).status, 401);
    assert.equal((await callSaas('GET', admUser.idToken, { action: 'get_leave_governance' })).status, 403);
    assert.equal((await callSaas('GET', mgrUser.idToken, { action: 'get_leave_governance' })).status, 403);
    assert.equal((await callSaas('GET', empUser.idToken, { action: 'get_leave_governance' })).status, 403);

    // 2. GET-only enforcement -> 405 on POST/PUT/DELETE
    assert.equal((await callSaas('POST', saUser.idToken, {}, { action: 'get_leave_governance' })).status, 405);
    assert.equal((await callSaas('PUT', saUser.idToken, { action: 'get_leave_governance' })).status, 405);
    assert.equal((await callSaas('DELETE', saUser.idToken, { action: 'get_leave_governance' })).status, 405);

    // 2b. Input validation: valid limits (1, 25, 50), invalid limits (abc, 0, -1, 1.5, 51, empty), malformed cursors -> 400
    for (const validLim of ['1', '25', '50']) {
      const okLim = await callSaas('GET', saUser.idToken, { action: 'get_leave_governance', limit: validLim });
      assert.equal(okLim.status, 200, `Expected 200 for limit=${validLim}`);
    }
    for (const badLim of ['', 'abc', '0', '-1', '1.5', '51']) {
      const errLim = await callSaas('GET', saUser.idToken, { action: 'get_leave_governance', limit: badLim });
      assert.equal(errLim.status, 400, `Expected 400 for limit=${badLim}`);
    }
    for (const badCur of ['', 'C_S1_A/extra', '../etc', 'C_S1_A..B', 'bad!cursor@']) {
      const errCur = await callSaas('GET', saUser.idToken, { action: 'get_leave_governance', cursor: badCur });
      assert.equal(errCur.status, 400, `Expected 400 for cursor=${badCur}`);
    }

    // 2c. Confirm invalid input triggers zero Firestore queries & simulated DB failure returns sanitized 500
    const origCollection = db.collection.bind(db);
    try {
      let queryCalled = false;
      db.collection = () => {
        queryCalled = true;
        throw new Error('SECRET_INTERNAL_DB_PATH_LEAK');
      };
      const noQueryBadLim = await callSaas('GET', saUser.idToken, { action: 'get_leave_governance', limit: 'abc' });
      assert.equal(noQueryBadLim.status, 400);
      assert.equal(queryCalled, false, 'Invalid limit must reject before Firestore query');

      const noQueryBadCur = await callSaas('GET', saUser.idToken, { action: 'get_leave_governance', cursor: 'bad/path' });
      assert.equal(noQueryBadCur.status, 400);
      assert.equal(queryCalled, false, 'Malformed cursor must reject before Firestore query');

      const dbFailRes = await callSaas('GET', saUser.idToken, { action: 'get_leave_governance', limit: '5' });
      assert.equal(dbFailRes.status, 500);
      assert.equal(dbFailRes.payload?.error, 'Unable to load leave governance summary.');
      assert.equal(JSON.stringify(dbFailRes.payload).includes('SECRET_INTERNAL_DB_PATH_LEAK'), false);
    } finally {
      db.collection = origCollection;
    }

    // 3. Pagination & whitelisted schema check across all pages
    const allCompanies = [];
    let cursor = null;
    let pages = 0;
    do {
      const q = { action: 'get_leave_governance', limit: '2' };
      if (cursor) q.cursor = cursor;
      const res = await callSaas('GET', saUser.idToken, q);
      assert.equal(res.status, 200);
      assert.equal(res.payload.success, true);
      assert.ok(res.payload.companies.length <= 2);
      allCompanies.push(...res.payload.companies);
      cursor = res.payload.hasMore ? res.payload.nextCursor : null;
      pages += 1;
      assert.ok(pages <= 20, 'Pagination loop safety');
    } while (cursor);

    const serialized = JSON.stringify(allCompanies);
    for (const forbidden of [
      'EMP_SECRET_1',
      'EMP_SECRET_2',
      'EMP_SECRET_3',
      'Alice Secret',
      'Secret block reason',
      'Secret leave reason',
      'secret.pdf',
      'failedEmployeeIds',
      'affectedEmployees',
      'blockedEmployees',
      'actorEmployeeId',
      'targetId',
    ]) {
      assert.equal(serialized.includes(forbidden), false, `Response leaked forbidden token: ${forbidden}`);
    }

    const alpha = allCompanies.find((c) => c.companyId === 'C_S1_A');
    assert.ok(alpha);
    assert.equal(alpha.policyConfigured, true);
    assert.equal(alpha.activeVersionId, 'v_s1_a');
    assert.deepEqual(
      alpha.enabledCategories.map((c) => c.code),
      ['CL', 'STUDY']
    );
    assert.equal(alpha.healthStatus, 'Healthy');
    assert.equal(alpha.latestCreditRun?.status, 'completed');
    assert.equal(alpha.latestCreditRun?.creditedCount, 15);

    const beta = allCompanies.find((c) => c.companyId === 'C_S1_B');
    assert.ok(beta);
    assert.equal(beta.healthStatus, 'Needs Attention');
    assert.equal(beta.latestCreditRun?.failedCount, 1);
    assert.equal(beta.latestMigrationRun?.blockedCount, 1);
    assert.equal(beta.settlementCounts.pendingAdmin, 1);
    assert.equal(beta.settlementCounts.total, 1);

    const gamma = allCompanies.find((c) => c.companyId === 'C_S1_C');
    assert.ok(gamma);
    assert.equal(gamma.policyConfigured, false);
    assert.equal(gamma.latestCreditRun, null);
    assert.equal(gamma.latestMigrationRun, null);
    assert.equal(gamma.settlementCounts.total, 0);
    assert.equal(gamma.healthStatus, 'Needs Attention');
    assert.ok(gamma.healthIssues.includes('Missing leave policy configuration'));
  }
);

test('Phase S1-B Unit: Super Admin Leave Governance UI wiring, page-level KPIs, pagination, filters, and read-only isolation', () => {
  const tabsSrc = fs.readFileSync(path.resolve('src/components/saas/SaasBillingTabs.tsx'), 'utf8');
  assert.match(tabsSrc, /'leave-governance'/);

  const navSrc = fs.readFileSync(path.resolve('src/config/navigation.ts'), 'utf8');
  assert.match(navSrc, /saasTab:\s*'leave-governance'/);
  assert.match(navSrc, /val === 'leave-governance'/);

  const saPageSrc = fs.readFileSync(path.resolve('src/pages/SuperAdminDashboardPage.tsx'), 'utf8');
  assert.match(saPageSrc, /activeTab === 'leave-governance' && <LeaveGovernanceTab \/>/);

  const govSrc = fs.readFileSync(path.resolve('src/components/saas/LeaveGovernanceTab.tsx'), 'utf8');
  assert.match(govSrc, /getSaasLeaveGovernanceApi\(/);
  assert.match(govSrc, /Current Page Summary/);
  assert.match(govSrc, /not unpaginated platform-wide totals/);
  assert.match(govSrc, /Load More Companies/);
  assert.match(govSrc, /handleRefresh/);
  assert.match(govSrc, /'All', 'Healthy', 'Needs Attention'/);
  assert.match(govSrc, /requestSeqRef = useRef\(0\)/);
  assert.match(govSrc, /const reqSeq = \+\+requestSeqRef\.current/);
  assert.match(govSrc, /if \(reqSeq !== requestSeqRef\.current\) return/);
  assert.match(govSrc, /if \(!hasMore \|\| !nextCursor \|\| isLoading \|\| isLoadingMore\) return/);
  assert.match(govSrc, /disabled=\{isLoading \|\| isLoadingMore\}/);
  assert.match(govSrc, /aria-label="Search loaded companies by name or ID"/);

  // Strictly read-only & no direct tenant Firestore/employee access
  assert.equal(/dbService|leave_requests|leave_balances|leave_ledger|getFirestore/.test(govSrc), false);
  assert.equal(/approveLeave|rejectLeave|reviewLeaveCancellation|executeCutover|runLeaveCredits|method:\s*'POST'/i.test(govSrc), false);
});
