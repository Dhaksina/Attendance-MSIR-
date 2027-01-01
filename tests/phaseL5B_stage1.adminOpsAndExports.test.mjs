import test from 'node:test';
import assert from 'node:assert/strict';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const settingsHandler = jiti('../api/admin/settings.ts').default;
const approvalActionHandler = jiti('../api/approvals/action.ts').default;
const { getAdminAuth, getAdminDb } = jiti('../api/_lib/firebaseAdmin.ts');
const { normalizeLeaveCategoryPolicyConfig } = jiti('../src/utils/leavePolicyEngine.ts');
const { acquireCompanyLeaveLock, releaseCompanyLeaveLock } = jiti('../api/admin/_leaveFoundation.ts');
const { initiateCompanyAllocationCycle } = jiti('../api/admin/_leaveSettlementEngine.ts');

const EMULATOR_READY =
  Boolean(process.env.FIRESTORE_EMULATOR_HOST) && Boolean(process.env.FIREBASE_AUTH_EMULATOR_HOST);

async function createToken(auth, email, claims) {
  const u = await auth.createUser({ email, password: 'Password@123' });
  await auth.setCustomUserClaims(u.uid, claims);
  const customToken = await auth.createCustomToken(u.uid, claims);
  const signInRes = await fetch(
    `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=demo`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    }
  );
  const json = await signInRes.json();
  return { uid: u.uid, idToken: json.idToken };
}

async function callHandler(handler, { method = 'GET', token, query = {}, body = {} }) {
  let statusCode = 200;
  let payload = null;
  const req = {
    method,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    query,
    body,
  };
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(data) {
      payload = data;
      return this;
    },
    send(data) {
      payload = typeof data === 'string' ? JSON.parse(data) : data;
      return this;
    },
    setHeader() {},
  };
  await handler(req, res);
  return { statusCode, payload };
}

test(
  'L5-B.2 Stage 1 Emulator: Admin Ops pagination, RBAC, manual adjustments & reversal, payroll exports & CSV sanitization, and settlement resume + >100 pagination',
  { skip: !EMULATOR_READY && 'Requires isolated Firebase Emulator (firebase.ci.json)' },
  async () => {
    const auth = getAdminAuth();
    const db = getAdminDb();

    const cid = 'CO_L5B_S1';
    const otherCid = 'CO_L5B_OTHER';
    const ts = Date.now();

    const [adm, mgr, emp1, emp2, emp3, superAdm, otherAdm] = await Promise.all([
      createToken(auth, `adm_${ts}@l5b.local`, { companyId: cid, employeeId: 'ADM_B1', role: 'admin' }),
      createToken(auth, `mgr_${ts}@l5b.local`, { companyId: cid, employeeId: 'MGR_B1', role: 'manager' }),
      createToken(auth, `e1_${ts}@l5b.local`, { companyId: cid, employeeId: 'EMP_B1', role: 'employee' }),
      createToken(auth, `e2_${ts}@l5b.local`, { companyId: cid, employeeId: 'EMP_B2', role: 'employee' }),
      createToken(auth, `e3_${ts}@l5b.local`, { companyId: cid, employeeId: 'EMP_B3', role: 'employee' }),
      createToken(auth, `sa_${ts}@l5b.local`, { role: 'super_admin', superAdminId: 'SA_B1', authVersion: 1 }),
      createToken(auth, `oadm_${ts}@l5b.local`, { companyId: otherCid, employeeId: 'OADM_B1', role: 'admin' }),
    ]);

    const policy = {
      companyId: cid,
      activeVersionId: 'v_l5b_1',
      effectiveFrom: '2026-01-01',
      leaveYearType: 'jan_dec',
      leaveYearStartMonth: 1,
      leaveYearStartDay: 1,
      sandwichLeaveEnabled: false,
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
          code: 'CL',
          name: 'Casual Leave',
          isPaid: true,
          annualEntitlement: 12,
          creditFrequency: 'quarterly',
          creditTiming: 'cycle_start',
          allocationFrequency: 'quarterly',
          carryForwardEnabled: false,
          encashable: true,
          maxBalance: 10,
          requiresApproval: true,
        }),
      ],
    };

    await Promise.all([
      db.doc(`companies/${cid}`).set({ companyId: cid, companyName: 'L5B Co', status: 'Active' }),
      db.doc(`companies/${otherCid}`).set({ companyId: otherCid, companyName: 'Other L5B Co', status: 'Active' }),
      db.doc(`companies/${cid}/settings/attendance`).set({ timezone: 'Asia/Kolkata', weeklyOffDays: [0, 6], holidays: [] }),
      db.doc(`companies/${cid}/settings/leave_policy`).set(policy),
      db.doc(`companies/${cid}/settings/leave_policy/versions/v_l5b_1`).set({
        versionId: 'v_l5b_1',
        companyId: cid,
        effectiveFrom: '2026-01-01',
        policy,
        createdAt: '2026-01-01T00:00:00Z',
        createdBy: 'seed',
      }),
      db.doc(`companies/${cid}/employees/ADM_B1`).set({ employeeId: 'ADM_B1', companyId: cid, fullName: 'Admin B1', department: 'HR', role: 'admin', status: 'Active', joiningDate: '2025-01-01', authUid: adm.uid }),
      db.doc(`companies/${cid}/employees/MGR_B1`).set({ employeeId: 'MGR_B1', companyId: cid, fullName: 'Manager B1', department: 'Eng', role: 'manager', status: 'Active', joiningDate: '2025-01-01', authUid: mgr.uid }),
      db.doc(`companies/${cid}/employees/EMP_B1`).set({ employeeId: 'EMP_B1', companyId: cid, fullName: '=HYPERLINK("http://evil")', department: 'Eng', role: 'employee', status: 'Active', joiningDate: '2025-01-01', managerEmployeeId: 'MGR_B1', authUid: emp1.uid }),
      db.doc(`companies/${cid}/employees/EMP_B2`).set({ employeeId: 'EMP_B2', companyId: cid, fullName: 'Emp B2', department: 'Ops', role: 'employee', status: 'Active', joiningDate: '2025-01-01', managerEmployeeId: 'MGR_B1', authUid: emp2.uid }),
      db.doc(`companies/${cid}/employees/EMP_B3`).set({ employeeId: 'EMP_B3', companyId: cid, fullName: 'Emp B3', department: 'Ops', role: 'employee', status: 'Active', joiningDate: '2025-01-01', managerEmployeeId: 'MGR_B1', authUid: emp3.uid }),
      db.doc(`companies/${otherCid}/employees/OADM_B1`).set({ employeeId: 'OADM_B1', companyId: otherCid, fullName: 'Other Admin', role: 'admin', status: 'Active', authUid: otherAdm.uid }),
      db.doc(`companies/${cid}/leave_ledger/SEED_E1_CL`).set({
        id: 'SEED_E1_CL', companyId: cid, employeeId: 'EMP_B1', categoryCode: 'CL', leaveYearKey: 'CY2026', periodKey: '2026-Q1',
        txType: 'AUTO_CREDIT', daysDelta: 6, reservedDelta: 0, policyVersionId: 'v_l5b_1', createdAt: '2026-01-02T00:00:00Z', actorId: 'system',
      }),
      db.doc(`companies/${cid}/leave_ledger/SEED_E2_CL`).set({
        id: 'SEED_E2_CL', companyId: cid, employeeId: 'EMP_B2', categoryCode: 'CL', leaveYearKey: 'CY2026', periodKey: '2026-Q1',
        txType: 'AUTO_CREDIT', daysDelta: 4, reservedDelta: 0, policyVersionId: 'v_l5b_1', createdAt: '2026-01-03T00:00:00Z', actorId: 'system',
      }),
      db.doc(`companies/${cid}/leave_ledger/SEED_E3_CL`).set({
        id: 'SEED_E3_CL', companyId: cid, employeeId: 'EMP_B3', categoryCode: 'CL', leaveYearKey: 'CY2026', periodKey: '2026-Q1',
        txType: 'AUTO_CREDIT', daysDelta: 3, reservedDelta: 0, policyVersionId: 'v_l5b_1', createdAt: '2026-01-04T00:00:00Z', actorId: 'system',
      }),
      db.doc(`companies/${cid}/leave_balances/EMP_B1`).set({ companyId: cid, employeeId: 'EMP_B1', categories: { CL: { available: 6, creditedTotal: 6, used: 0 } } }),
      db.doc(`companies/${cid}/leave_balances/EMP_B2`).set({ companyId: cid, employeeId: 'EMP_B2', categories: { CL: { available: 4, creditedTotal: 4, used: 0 } } }),
      db.doc(`companies/${cid}/leave_balances/EMP_B3`).set({ companyId: cid, employeeId: 'EMP_B3', categories: { CL: { available: 3, creditedTotal: 3, used: 0 } } }),
    ]);

    // =========================================================================
    // 1. RBAC, Tenant Isolation & Pagination for leave-admin-ops
    // =========================================================================
    assert.equal((await callHandler(settingsHandler, { method: 'GET', query: { op: 'leave-admin-ops' } })).statusCode, 401);
    assert.equal((await callHandler(settingsHandler, { method: 'GET', token: mgr.idToken, query: { op: 'leave-admin-ops' } })).statusCode, 403);
    assert.equal((await callHandler(settingsHandler, { method: 'GET', token: emp1.idToken, query: { op: 'leave-admin-ops' } })).statusCode, 403);
    assert.equal((await callHandler(settingsHandler, { method: 'GET', token: superAdm.idToken, query: { op: 'leave-admin-ops' } })).statusCode, 403);
    assert.equal((await callHandler(settingsHandler, { method: 'GET', token: otherAdm.idToken, query: { op: 'leave-admin-ops', companyId: cid } })).statusCode, 403);

    // Invalid limit rejected (max 50)
    assert.equal((await callHandler(settingsHandler, { method: 'GET', token: adm.idToken, query: { op: 'leave-admin-ops', limit: '51' } })).statusCode, 400);
    assert.equal((await callHandler(settingsHandler, { method: 'GET', token: adm.idToken, query: { op: 'leave-admin-ops', limit: '0' } })).statusCode, 400);

    // Paginate balances (limit=2 -> 3 pages for 5 employees, 0 duplicates)
    const seenEmpIds = new Set();
    let balCursor = null;
    for (let p = 0; p < 5; p++) {
      const r = await callHandler(settingsHandler, {
        method: 'GET',
        token: adm.idToken,
        query: { op: 'leave-admin-ops', view: 'balances', limit: '2', ...(balCursor ? { cursor: balCursor } : {}) },
      });
      assert.equal(r.statusCode, 200);
      for (const item of r.payload.items) {
        assert.equal(seenEmpIds.has(item.employeeId), false);
        seenEmpIds.add(item.employeeId);
      }
      if (!r.payload.hasMore) break;
      balCursor = r.payload.nextCursor;
    }
    assert.equal(seenEmpIds.size, 5);

    // =========================================================================
    // 2. Manual Leave Balance Adjustments: Add, Deduct, Self-Block, maxBalance, Non-Negative, Lock, Idempotency & Reversal
    // =========================================================================
    // Self-adjustment rejected (403)
    const selfAdj = await callHandler(settingsHandler, {
      method: 'POST',
      token: adm.idToken,
      query: { op: 'leave-admin-ops' },
      body: { action: 'manual_adjustment', employeeId: 'ADM_B1', categoryCode: 'CL', adjustmentType: 'MANUAL_ADJUSTMENT_ADD', days: 1, reason: 'Self add attempt', idempotencyKey: 'SELF1' },
    });
    assert.equal(selfAdj.statusCode, 403);

    // Invalid days (non-0.5 increment) & short reason rejected (400)
    assert.equal(
      (await callHandler(settingsHandler, {
        method: 'POST', token: adm.idToken, query: { op: 'leave-admin-ops' },
        body: { action: 'manual_adjustment', employeeId: 'EMP_B1', categoryCode: 'CL', adjustmentType: 'MANUAL_ADJUSTMENT_ADD', days: 0.3, reason: 'Valid reason', idempotencyKey: 'BAD_DAY' },
      })).statusCode,
      400
    );
    assert.equal(
      (await callHandler(settingsHandler, {
        method: 'POST', token: adm.idToken, query: { op: 'leave-admin-ops' },
        body: { action: 'manual_adjustment', employeeId: 'EMP_B1', categoryCode: 'CL', adjustmentType: 'MANUAL_ADJUSTMENT_ADD', days: 1, reason: 'abc', idempotencyKey: 'BAD_RSN' },
      })).statusCode,
      400
    );

    // maxBalance strictly enforced (EMP_B1 has 6, maxBalance = 10 -> +4.5 = 10.5 -> 400)
    const overMax = await callHandler(settingsHandler, {
      method: 'POST', token: adm.idToken, query: { op: 'leave-admin-ops' },
      body: { action: 'manual_adjustment', employeeId: 'EMP_B1', categoryCode: 'CL', adjustmentType: 'MANUAL_ADJUSTMENT_ADD', days: 4.5, reason: 'Exceeds max balance cap', idempotencyKey: 'OVERMAX' },
    });
    assert.equal(overMax.statusCode, 400);
    assert.match(String(overMax.payload.error || ''), /maxBalance/i);

    // Negative balance strictly blocked (EMP_B1 has 6 -> -6.5 = -0.5 -> 400)
    const negBal = await callHandler(settingsHandler, {
      method: 'POST', token: adm.idToken, query: { op: 'leave-admin-ops' },
      body: { action: 'manual_adjustment', employeeId: 'EMP_B1', categoryCode: 'CL', adjustmentType: 'MANUAL_ADJUSTMENT_DEDUCT', days: 6.5, reason: 'Exceeds available balance', idempotencyKey: 'NEGBAL' },
    });
    assert.equal(negBal.statusCode, 400);
    assert.match(String(negBal.payload.error || ''), /negative available balance/i);

    // Lock contention blocked (409)
    await acquireCompanyLeaveLock(db, { companyId: cid, runId: 'OTHER_RUN', ownerExecId: 'other_exec_1', operationType: 'leave_credit', lockTtlMs: 30_000 });
    const lockBlocked = await callHandler(settingsHandler, {
      method: 'POST', token: adm.idToken, query: { op: 'leave-admin-ops' },
      body: { action: 'manual_adjustment', employeeId: 'EMP_B1', categoryCode: 'CL', adjustmentType: 'MANUAL_ADJUSTMENT_ADD', days: 1, reason: 'Blocked by active lock', idempotencyKey: 'LOCKED1' },
    });
    assert.equal(lockBlocked.statusCode, 409);
    await releaseCompanyLeaveLock(db, cid, 'other_exec_1');

    // Valid ADD (+2.5 -> 8.5 <= 10)
    const addOk = await callHandler(settingsHandler, {
      method: 'POST', token: adm.idToken, query: { op: 'leave-admin-ops' },
      body: { action: 'manual_adjustment', employeeId: 'EMP_B1', categoryCode: 'CL', adjustmentType: 'MANUAL_ADJUSTMENT_ADD', days: 2.5, reason: 'Opening balance correction', idempotencyKey: 'ADJ_ADD_1' },
    });
    assert.equal(addOk.statusCode, 200);
    assert.equal(addOk.payload.beforeAvailable, 6);
    assert.equal(addOk.payload.afterAvailable, 8.5);
    const addTxId = addOk.payload.entry.id;

    // Duplicate idempotency key rejected (409)
    const dupAdd = await callHandler(settingsHandler, {
      method: 'POST', token: adm.idToken, query: { op: 'leave-admin-ops' },
      body: { action: 'manual_adjustment', employeeId: 'EMP_B1', categoryCode: 'CL', adjustmentType: 'MANUAL_ADJUSTMENT_ADD', days: 2.5, reason: 'Duplicate retry', idempotencyKey: 'ADJ_ADD_1' },
    });
    assert.equal(dupAdd.statusCode, 409);

    // Valid DEDUCT (-1.5 -> 7.0)
    const dedOk = await callHandler(settingsHandler, {
      method: 'POST', token: adm.idToken, query: { op: 'leave-admin-ops' },
      body: { action: 'manual_adjustment', employeeId: 'EMP_B1', categoryCode: 'CL', adjustmentType: 'MANUAL_ADJUSTMENT_DEDUCT', days: 1.5, reason: 'Audit reconciliation deduct', idempotencyKey: 'ADJ_DED_1' },
    });
    assert.equal(dedOk.statusCode, 200);
    assert.equal(dedOk.payload.afterAvailable, 7);

    // Compensating reversal of ADD (-2.5 -> 4.5); original ledger row untouched
    const revOk = await callHandler(settingsHandler, {
      method: 'POST', token: adm.idToken, query: { op: 'leave-admin-ops' },
      body: { action: 'reverse_manual_adjustment', originalTxId: addTxId, reason: 'Entered on wrong employee' },
    });
    assert.equal(revOk.statusCode, 200);
    assert.equal(revOk.payload.entry.id, `MADJ_REV_${addTxId}`);
    assert.equal(revOk.payload.entry.txType, 'MANUAL_ADJUSTMENT_DEDUCT');
    assert.equal(revOk.payload.afterAvailable, 4.5);
    assert.equal((await db.doc(`companies/${cid}/leave_ledger/${addTxId}`).get()).exists, true);
    // Finding 5: MANUAL_ADJUSTMENT_DEDUCT reduces creditedTotal cleanly (6 + 2.5 - 1.5 - 2.5 = 4.5)
    const balAfterRev = (await db.doc(`companies/${cid}/leave_balances/EMP_B1`).get()).data();
    assert.equal(balAfterRev.categories.CL.creditedTotal, 4.5);
    assert.equal(balAfterRev.categories.CL.available, 4.5);
    assert.equal(balAfterRev.casualLeave.total, 4.5);

    // Duplicate reversal rejected (409)
    assert.equal(
      (await callHandler(settingsHandler, {
        method: 'POST', token: adm.idToken, query: { op: 'leave-admin-ops' },
        body: { action: 'reverse_manual_adjustment', originalTxId: addTxId, reason: 'Duplicate reversal' },
      })).statusCode,
      409
    );

    // Ledger filter & pagination (view=ledger, employeeId=EMP_B1, txType=MANUAL_ADJUSTMENT_DEDUCT)
    const ledFiltered = await callHandler(settingsHandler, {
      method: 'GET', token: adm.idToken,
      query: { op: 'leave-admin-ops', view: 'ledger', employeeId: 'EMP_B1', categoryCode: 'CL', txType: 'MANUAL_ADJUSTMENT_DEDUCT', limit: '1' },
    });
    assert.equal(ledFiltered.statusCode, 200);
    assert.equal(ledFiltered.payload.entries.length, 1);
    assert.equal(ledFiltered.payload.hasMore, true);

    // =========================================================================
    // 3. Payroll Export Foundations (Encashment + Comp Off + Duplicate Prevention + Reversed Exclusion + CSV Formula Sanitization)
    // =========================================================================
    await Promise.all([
      db.doc(`companies/${cid}/leave_settlement_proposals/PROP_ENC_1`).set({
        id: 'PROP_ENC_1', companyId: cid, employeeId: 'EMP_B1', employeeName: '=HYPERLINK("http://evil")',
        categoryCode: 'CL', categoryName: 'Casual Leave', leaveYearKey: 'CY2026', periodKey: '2026-Q1',
        periodStart: '2026-01-01', periodEnd: '2026-03-31', unusedDays: 3.5, payableDays: 3.5,
        carryForwardDays: 0, expiredDays: 0, processingDate: '2026-04-01', status: 'Approved', policyVersionId: 'v_l5b_1',
        reviewedBy: 'ADM_B1', reviewedAt: '2026-04-02T00:00:00Z', createdAt: '2026-04-01T00:00:00Z',
      }),
      db.doc(`companies/${cid}/comp_off_payouts/COMP_PAY_2026-03_EMP_B1`).set({
        id: 'COMP_PAY_2026-03_EMP_B1', companyId: cid, employeeId: 'EMP_B1', employeeName: '+CMD|calc',
        monthKey: '2026-03', grossSalary: 30000, grossSalaryPaise: 3000000, perDayRate: 1000, perDayRatePaise: 100000,
        creditsPaidCount: 2, creditIds: ['C1', 'C2'], totalPayoutAmount: 2000, totalPayoutPaise: 200000,
        generatedBy: 'ADM_B1', generatedAt: '2026-04-01T00:00:00Z', status: 'Active',
      }),
      db.doc(`companies/${cid}/comp_off_payouts/COMP_PAY_2026-03_EMP_B2`).set({
        id: 'COMP_PAY_2026-03_EMP_B2', companyId: cid, employeeId: 'EMP_B2', employeeName: 'Reversed Emp',
        monthKey: '2026-03', grossSalary: 30000, grossSalaryPaise: 3000000, perDayRate: 1000, perDayRatePaise: 100000,
        creditsPaidCount: 1, creditIds: ['C3'], totalPayoutAmount: 1000, totalPayoutPaise: 100000,
        generatedBy: 'ADM_B1', generatedAt: '2026-04-01T00:00:00Z', status: 'Reversed',
      }),
    ]);

    // RBAC on payroll-export
    assert.equal((await callHandler(settingsHandler, { method: 'GET', token: mgr.idToken, query: { op: 'payroll-export' } })).statusCode, 403);
    assert.equal((await callHandler(settingsHandler, { method: 'GET', token: superAdm.idToken, query: { op: 'payroll-export' } })).statusCode, 403);

    // Export approved leave encashment (decimal days only, CSV formula sanitized)
    const encExp = await callHandler(settingsHandler, {
      method: 'POST', token: adm.idToken, query: { op: 'payroll-export' },
      body: { action: 'create_export_batch', exportType: 'leave_encashment', payrollPeriod: '2026-04', periodKey: '2026-Q1', idempotencyKey: 'ENC_2026Q1' },
    });
    assert.equal(encExp.statusCode, 200);
    assert.equal(encExp.payload.batch.recordCount, 1);
    assert.equal(encExp.payload.batch.totalPayableDays, 3.5);
    assert.equal(encExp.payload.batch.totalPayoutPaise, undefined); // Zero fabricated currency!
    assert.ok(encExp.payload.csv.includes(`"'=HYPERLINK(""http://evil"")"`)); // Formula-injection sanitized!

    // Stamped source record excluded from a second batch (duplicate-export prevention)
    const encDupBatch = await callHandler(settingsHandler, {
      method: 'POST', token: adm.idToken, query: { op: 'payroll-export' },
      body: { action: 'create_export_batch', exportType: 'leave_encashment', payrollPeriod: '2026-04', periodKey: '2026-Q1', idempotencyKey: 'ENC_2026Q1_DUP' },
    });
    assert.equal(encDupBatch.statusCode, 400);

    // Same idempotencyKey replays idempotently
    const encReplay = await callHandler(settingsHandler, {
      method: 'POST', token: adm.idToken, query: { op: 'payroll-export' },
      body: { action: 'create_export_batch', exportType: 'leave_encashment', payrollPeriod: '2026-04', periodKey: '2026-Q1', idempotencyKey: 'ENC_2026Q1' },
    });
    assert.equal(encReplay.statusCode, 200);
    assert.equal(encReplay.payload.idempotentReplay, true);

    // Read-only idempotent re-download via GET ?batchId=
    const redownload = await callHandler(settingsHandler, {
      method: 'GET', token: adm.idToken,
      query: { op: 'payroll-export', batchId: encExp.payload.batch.batchId },
    });
    assert.equal(redownload.statusCode, 200);
    assert.equal(redownload.payload.idempotentRedownload, true);
    assert.equal(redownload.payload.csv, encExp.payload.csv);

    // Export Comp Off payouts: Active exported with integer paise & rupees; Reversed excluded; formula sanitized
    const cofExp = await callHandler(settingsHandler, {
      method: 'POST', token: adm.idToken, query: { op: 'payroll-export' },
      body: { action: 'create_export_batch', exportType: 'comp_off_payout', payrollPeriod: '2026-04', monthKey: '2026-03', idempotencyKey: 'COF_202603' },
    });
    assert.equal(cofExp.statusCode, 200);
    assert.equal(cofExp.payload.batch.recordCount, 1);
    assert.equal(cofExp.payload.batch.totalPayoutPaise, 200000);
    assert.equal(cofExp.payload.batch.totalPayoutRupees, '2000.00');
    assert.equal(cofExp.payload.rows[0].employeeId, 'EMP_B1');
    assert.ok(cofExp.payload.csv.includes(`'+CMD|calc`));
    assert.equal(cofExp.payload.csv.includes(',+CMD|calc,'), false);

    // =========================================================================
    // 4. Paused Settlement Runs: Cumulative Counters on Resume + >100 Proposal Pagination
    // =========================================================================
    const runId = 'ALLOC_L5B_RESUME_TEST';
    const chunk1 = await initiateCompanyAllocationCycle({
      db,
      companyId: cid,
      executedBy: 'ADM_B1',
      targetDate: '2026-03-31',
      runId,
      batchSize: 2,
      maxEmployeesPerRun: 2,
    });
    assert.equal(chunk1.status, 'paused_for_continuation');
    assert.equal(chunk1.hasMore, true);
    assert.ok(chunk1.cursorEmpId);

    const chunk2 = await initiateCompanyAllocationCycle({
      db,
      companyId: cid,
      executedBy: 'ADM_B1',
      targetDate: '2026-03-31',
      runId,
      cursorEmpId: chunk1.cursorEmpId,
      batchSize: 10,
    });
    assert.equal(chunk2.status, 'completed');
    assert.equal(chunk2.processedCount, 5);
    // Cumulative counters must sum chunk1 + chunk2 (EMP_B1, EMP_B2, EMP_B3 created drafts; ADM_B1 & MGR_B1 skipped)
    assert.equal(chunk2.draftCreatedCount + chunk2.postponedCount + chunk2.skippedCount, 5);
    const runDoc = (await db.doc(`companies/${cid}/leave_credit_runs/${runId}`).get()).data();
    assert.equal(runDoc.draftCreatedCount, chunk2.draftCreatedCount);
    assert.equal(runDoc.skippedCount, chunk2.skippedCount);

    // Seed 110 proposals in a dedicated pagination tenant (EMP_TAIL at index 108)
    const pagCid = 'CO_L5B_PAG110';
    const [pagAdm, pagEmp] = await Promise.all([
      createToken(auth, `padm_${ts}@l5b.local`, { companyId: pagCid, employeeId: 'PADM', role: 'admin' }),
      createToken(auth, `pemp_${ts}@l5b.local`, { companyId: pagCid, employeeId: 'EMP_TAIL', role: 'employee' }),
    ]);
    await Promise.all([
      db.doc(`companies/${pagCid}`).set({ companyId: pagCid, status: 'Active' }),
      db.doc(`companies/${pagCid}/employees/PADM`).set({ employeeId: 'PADM', companyId: pagCid, role: 'admin', status: 'Active', authUid: pagAdm.uid }),
      db.doc(`companies/${pagCid}/employees/EMP_TAIL`).set({ employeeId: 'EMP_TAIL', companyId: pagCid, role: 'employee', status: 'Active', authUid: pagEmp.uid }),
      db.doc(`companies/${pagCid}/leave_credit_runs/ALLOC_PAUSED_1`).set({
        id: 'ALLOC_PAUSED_1', companyId: pagCid, runType: 'SETTLEMENT_PROPOSAL', cycleKey: '2026-Q1',
        status: 'paused_for_continuation', cursorEmpId: 'EMP_050', processedCount: 50, failedEmployeeIds: [], startedAt: '2026-04-01T01:00:00Z',
      }),
    ]);

    const batchWrites = [];
    for (let i = 1; i <= 110; i++) {
      const id = `P_${String(i).padStart(3, '0')}`;
      const empId = i === 108 ? 'EMP_TAIL' : `EMP_${String(i).padStart(3, '0')}`;
      batchWrites.push(
        db.doc(`companies/${pagCid}/leave_settlement_proposals/${id}`).set({
          id,
          companyId: pagCid,
          employeeId: empId,
          employeeName: empId,
          categoryCode: 'CL',
          categoryName: 'Casual Leave',
          leaveYearKey: 'CY2026',
          periodKey: '2026-Q1',
          periodStart: '2026-01-01',
          periodEnd: '2026-03-31',
          unusedDays: 2,
          payableDays: 2,
          processingDate: '2026-04-01',
          status: 'Pending_Admin',
          policyVersionId: 'v1',
          createdAt: `2026-04-01T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z`,
        })
      );
    }
    await Promise.all(batchWrites);

    // Admin paginates all 110 proposals (50 + 50 + 10) with zero duplicates and receives paused run metadata
    const seenProps = new Set();
    let propCursor = null;
    let firstRuns = null;
    for (let p = 0; p < 5; p++) {
      const r = await callHandler(approvalActionHandler, {
        method: 'GET',
        token: pagAdm.idToken,
        query: { op: 'leave-settlement', limit: '50', ...(propCursor ? { cursor: propCursor } : {}) },
      });
      assert.equal(r.statusCode, 200);
      if (p === 0) firstRuns = r.payload.runs;
      for (const pr of r.payload.proposals) {
        assert.equal(seenProps.has(pr.id), false);
        seenProps.add(pr.id);
      }
      if (!r.payload.hasMore) break;
      propCursor = r.payload.nextCursor;
    }
    assert.equal(seenProps.size, 110);
    assert.ok(Array.isArray(firstRuns) && firstRuns.some((r) => r.id === 'ALLOC_PAUSED_1' && r.cursorEmpId === 'EMP_050'));

    // Employee at position 108 sees their own proposal directly without truncation!
    const empPropRes = await callHandler(approvalActionHandler, {
      method: 'GET',
      token: pagEmp.idToken,
      query: { op: 'leave-settlement', limit: '25' },
    });
    assert.equal(empPropRes.statusCode, 200);
    assert.equal(empPropRes.payload.proposals.length, 1);
    assert.equal(empPropRes.payload.proposals[0].id, 'P_108');

    // =========================================================================
    // 5. Checkpoint 1 Remediation Regression Tests (Findings 1, 2, 3, 4)
    // =========================================================================
    const remCid = 'CO_L5B_REM1';
    const remAdm = await createToken(auth, `radm_${ts}@l5b.local`, { companyId: remCid, employeeId: 'RADM', role: 'admin' });
    await Promise.all([
      db.doc(`companies/${remCid}`).set({ companyId: remCid, status: 'Active' }),
      db.doc(`companies/${remCid}/employees/RADM`).set({ employeeId: 'RADM', companyId: remCid, fullName: 'Rem Admin', department: 'HR', role: 'admin', status: 'Active', authUid: remAdm.uid }),
    ]);

    // Finding 1: Payroll export history pagination with exportType filter behind newer non-matching batches
    const batchSeeds = [];
    for (let i = 1; i <= 6; i++) {
      batchSeeds.push(
        db.doc(`companies/${remCid}/payroll_export_batches/PAYEXP_COF_NEW_${i}`).set({
          batchId: `PAYEXP_COF_NEW_${i}`, companyId: remCid, exportType: 'comp_off_payout',
          payrollPeriod: '2026-05', status: 'Generated', recordCount: 1, sourceIds: [`C${i}`],
          totalPayoutPaise: 100000, totalPayoutRupees: '1000.00',
          exportedAt: `2026-05-0${i}T10:00:00Z`, exportedBy: 'RADM', exportedByEmployeeId: 'RADM', idempotencyKey: `NEW_${i}`,
        })
      );
    }
    batchSeeds.push(
      db.doc(`companies/${remCid}/payroll_export_batches/PAYEXP_ENC_OLD_1`).set({
        batchId: 'PAYEXP_ENC_OLD_1', companyId: remCid, exportType: 'leave_encashment',
        payrollPeriod: '2026-04', status: 'Generated', recordCount: 1, sourceIds: ['E1'], totalPayableDays: 2,
        exportedAt: '2026-04-01T10:00:00Z', exportedBy: 'RADM', exportedByEmployeeId: 'RADM', idempotencyKey: 'OLD_1',
      }),
      db.doc(`companies/${remCid}/payroll_export_batches/PAYEXP_ENC_OLD_2`).set({
        batchId: 'PAYEXP_ENC_OLD_2', companyId: remCid, exportType: 'leave_encashment',
        payrollPeriod: '2026-04', status: 'Generated', recordCount: 1, sourceIds: ['E2'], totalPayableDays: 3,
        exportedAt: '2026-04-02T10:00:00Z', exportedBy: 'RADM', exportedByEmployeeId: 'RADM', idempotencyKey: 'OLD_2',
      })
    );
    await Promise.all(batchSeeds);

    const encPage1 = await callHandler(settingsHandler, {
      method: 'GET', token: remAdm.idToken,
      query: { op: 'payroll-export', exportType: 'leave_encashment', limit: '1' },
    });
    assert.equal(encPage1.statusCode, 200);
    assert.equal(encPage1.payload.batches.length, 1);
    assert.equal(encPage1.payload.batches[0].batchId, 'PAYEXP_ENC_OLD_2');
    assert.equal(encPage1.payload.hasMore, true);
    assert.ok(encPage1.payload.nextCursor);

    const encPage2 = await callHandler(settingsHandler, {
      method: 'GET', token: remAdm.idToken,
      query: { op: 'payroll-export', exportType: 'leave_encashment', limit: '1', cursor: encPage1.payload.nextCursor },
    });
    assert.equal(encPage2.statusCode, 200);
    assert.equal(encPage2.payload.batches.length, 1);
    assert.equal(encPage2.payload.batches[0].batchId, 'PAYEXP_ENC_OLD_1');
    assert.equal(encPage2.payload.hasMore, false);

    // Finding 3: Payroll batch creation scans beyond 200 already-exported proposals to find #206
    const propSeeds = [];
    for (let i = 1; i <= 205; i++) {
      const id = `PR_${String(i).padStart(3, '0')}`;
      propSeeds.push(
        db.doc(`companies/${remCid}/leave_settlement_proposals/${id}`).set({
          id, companyId: remCid, employeeId: `E_${i}`, employeeName: `Emp ${i}`,
          categoryCode: 'CL', categoryName: 'Casual Leave', leaveYearKey: 'CY2026', periodKey: '2026-Q1',
          periodStart: '2026-01-01', periodEnd: '2026-03-31', unusedDays: 1, payableDays: 1,
          processingDate: '2026-04-01', status: 'Approved', policyVersionId: 'v1',
          payrollExportBatchId: 'PAYEXP_ENC_PRIOR', exportedAt: '2026-04-02T00:00:00Z',
          createdAt: '2026-04-01T00:00:00Z',
        })
      );
    }
    propSeeds.push(
      db.doc(`companies/${remCid}/leave_settlement_proposals/PR_206_TARGET`).set({
        id: 'PR_206_TARGET', companyId: remCid, employeeId: 'E_206', employeeName: 'Target 206',
        categoryCode: 'CL', categoryName: 'Casual Leave', leaveYearKey: 'CY2026', periodKey: '2026-Q1',
        periodStart: '2026-01-01', periodEnd: '2026-03-31', unusedDays: 2.5, payableDays: 2.5,
        processingDate: '2026-04-01', status: 'Approved', policyVersionId: 'v1',
        createdAt: '2026-04-01T00:00:00Z',
      })
    );
    await Promise.all(propSeeds);

    const scan206 = await callHandler(settingsHandler, {
      method: 'POST', token: remAdm.idToken, query: { op: 'payroll-export' },
      body: { action: 'create_export_batch', exportType: 'leave_encashment', payrollPeriod: '2026-04', periodKey: '2026-Q1', idempotencyKey: 'SCAN206' },
    });
    assert.equal(scan206.statusCode, 200);
    assert.equal(scan206.payload.batch.recordCount, 1);
    assert.equal(scan206.payload.batch.totalPayableDays, 2.5);
    assert.equal(scan206.payload.rows[0].sourceId, 'PR_206_TARGET');

    // Finding 4: Settlement run pagination filters SETTLEMENT_PROPOSAL before pagination (past 45 newer credit runs)
    const runSeeds = [];
    for (let i = 1; i <= 45; i++) {
      runSeeds.push(
        db.doc(`companies/${remCid}/leave_credit_runs/CRED_${String(i).padStart(2, '0')}`).set({
          id: `CRED_${String(i).padStart(2, '0')}`, companyId: remCid, runType: 'SCHEDULED_CREDIT',
          cycleKey: '2026-Q2', status: 'completed', processedCount: 5, failedEmployeeIds: [],
          startedAt: `2026-06-01T00:${String(i).padStart(2, '0')}:00Z`,
        })
      );
    }
    runSeeds.push(
      db.doc(`companies/${remCid}/leave_credit_runs/ALLOC_OLD_1`).set({
        id: 'ALLOC_OLD_1', companyId: remCid, runType: 'SETTLEMENT_PROPOSAL',
        cycleKey: '2026-Q1', status: 'completed', processedCount: 10, failedEmployeeIds: [],
        startedAt: '2026-04-01T00:01:00Z',
      }),
      db.doc(`companies/${remCid}/leave_credit_runs/ALLOC_OLD_2`).set({
        id: 'ALLOC_OLD_2', companyId: remCid, runType: 'SETTLEMENT_PROPOSAL',
        cycleKey: '2026-Q1', status: 'paused_for_continuation', cursorEmpId: 'E_10', processedCount: 10, failedEmployeeIds: [],
        startedAt: '2026-04-01T00:02:00Z',
      })
    );
    await Promise.all(runSeeds);

    const runPage1 = await callHandler(approvalActionHandler, {
      method: 'GET', token: remAdm.idToken,
      query: { op: 'leave-settlement', limit: '5', runsLimit: '1' },
    });
    assert.equal(runPage1.statusCode, 200);
    assert.equal(runPage1.payload.runs.length, 1);
    assert.equal(runPage1.payload.runs[0].id, 'ALLOC_OLD_2');
    assert.equal(runPage1.payload.runsHasMore, true);
    assert.ok(runPage1.payload.runsNextCursor);

    const runPage2 = await callHandler(approvalActionHandler, {
      method: 'GET', token: remAdm.idToken,
      query: { op: 'leave-settlement', limit: '5', runsLimit: '1', runsCursor: runPage1.payload.runsNextCursor },
    });
    assert.equal(runPage2.statusCode, 200);
    assert.equal(runPage2.payload.runs.length, 1);
    assert.equal(runPage2.payload.runs[0].id, 'ALLOC_OLD_1');
    assert.equal(runPage2.payload.runsHasMore, false);

    // Finding 2: Chunked pagination cursor returns last scanned doc.id when MAX_CHUNKS (400 docs) is hit with 0 matches,
    // and balances pagination uses doc.id even when doc.id !== employeeId
    const emp410Seeds = [];
    for (let i = 1; i <= 405; i++) {
      const docId = `EMP_A_${String(i).padStart(3, '0')}`;
      emp410Seeds.push(
        db.doc(`companies/${remCid}/employees/${docId}`).set({
          employeeId: docId, companyId: remCid, fullName: `Alpha ${i}`, department: 'Alpha', role: 'employee', status: 'Active',
        })
      );
    }
    emp410Seeds.push(
      db.doc(`companies/${remCid}/employees/EMP_Z_LEGACY_DOC`).set({
        employeeId: 'EMP_Z_TARGET', companyId: remCid, fullName: 'Zeta Needle', department: 'Zeta', role: 'employee', status: 'Active',
      })
    );
    await Promise.all(emp410Seeds);

    const sparsePage1 = await callHandler(settingsHandler, {
      method: 'GET', token: remAdm.idToken,
      query: { op: 'leave-admin-ops', view: 'balances', department: 'Zeta', limit: '5' },
    });
    assert.equal(sparsePage1.statusCode, 200);
    assert.equal(sparsePage1.payload.items.length, 0);
    assert.equal(sparsePage1.payload.hasMore, true);
    assert.ok(sparsePage1.payload.nextCursor); // Never null when more records remain!

    const sparsePage2 = await callHandler(settingsHandler, {
      method: 'GET', token: remAdm.idToken,
      query: { op: 'leave-admin-ops', view: 'balances', department: 'Zeta', limit: '5', cursor: sparsePage1.payload.nextCursor },
    });
    assert.equal(sparsePage2.statusCode, 200);
    assert.equal(sparsePage2.payload.items.length, 1);
    assert.equal(sparsePage2.payload.items[0].employeeId, 'EMP_Z_TARGET');
    assert.equal(sparsePage2.payload.hasMore, false);
  }
);
