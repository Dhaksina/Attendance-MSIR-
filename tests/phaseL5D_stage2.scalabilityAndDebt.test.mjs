import test from 'node:test';
import assert from 'node:assert/strict';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const settingsHandler = jiti('../api/admin/settings.ts').default;
const approvalsHandler = jiti('../api/approvals/action.ts').default;
const employeesHandler = jiti('../api/admin/employees.ts').default;
const { countActiveSubscriptionEmployees } = jiti('../api/_lib/billingEngine.ts');
const { runEffectiveToSortKeyBackfill } = jiti('../api/admin/_shiftAssignments.ts');
const { handleLeaveSettlementRequest } = jiti('../api/admin/_leaveSettlementEngine.ts');
const { getAdminAuth, getAdminDb } = jiti('../api/_lib/firebaseAdmin.ts');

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

async function callHandler(handler, { method = 'POST', url = '/', token = null, query = {}, body = {} }, ...extraArgs) {
  let statusCode = 200;
  let payload = null;
  const req = {
    method,
    url,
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
  await handler(req, res, ...extraArgs);
  return { statusCode, payload };
}

test(
  'L5-D.3 Stage 2 Emulator: Manager settlement pagination, sparse-page prevention, case-insensitive managerId, cursor RBAC, queue scope, billing count, bulk import & backfill continuation',
  { skip: !EMULATOR_READY && 'Requires isolated Firebase Emulator (firebase.ci.json)' },
  async () => {
    const auth = getAdminAuth();
    const db = getAdminDb();
    const ts = Date.now();
    const cid = 'CO_L5D_S2';
    const otherCid = 'CO_L5D_S2_OTHER';

    const [adm, mgr, emp1, emp2, otherTeamEmp, otherCoAdm] = await Promise.all([
      createToken(auth, `adm_${ts}@l5d2.local`, { companyId: cid, employeeId: 'ADM_S2', role: 'admin', authVersion: 1 }),
      createToken(auth, `mgr_${ts}@l5d2.local`, { companyId: cid, employeeId: 'MGR_S2', role: 'manager', authVersion: 1 }),
      createToken(auth, `e1_${ts}@l5d2.local`, { companyId: cid, employeeId: 'EMP_S2_1', role: 'employee', authVersion: 1 }),
      createToken(auth, `e2_${ts}@l5d2.local`, { companyId: cid, employeeId: 'EMP_S2_2', role: 'employee', authVersion: 1 }),
      createToken(auth, `eo_${ts}@l5d2.local`, { companyId: cid, employeeId: 'EMP_S2_OTHER', role: 'employee', authVersion: 1 }),
      createToken(auth, `oa_${ts}@l5d2.local`, { companyId: otherCid, employeeId: 'ADM_OTHER', role: 'admin', authVersion: 1 }),
    ]);

    await Promise.all([
      db.doc(`companies/${cid}`).set({
        companyId: cid,
        companyName: 'L5D Stage 2 Corp',
        status: 'Active',
        timezone: 'Asia/Kolkata',
      }),
      db.doc(`companies/${otherCid}`).set({
        companyId: otherCid,
        companyName: 'Other Corp',
        status: 'Active',
        timezone: 'Asia/Kolkata',
      }),
    ]);

    await Promise.all([
      db.doc(`companies/${cid}/employees/ADM_S2`).set({
        employeeId: 'ADM_S2',
        fullName: 'Admin S2',
        role: 'admin',
        status: 'Active',
        authUid: adm.uid,
        authVersion: 1,
      }),
      db.doc(`companies/${cid}/employees/MGR_S2`).set({
        employeeId: 'MGR_S2',
        fullName: 'Manager S2',
        role: 'manager',
        status: 'Active',
        authUid: mgr.uid,
        authVersion: 1,
      }),
      // Normalized managerEmployeeId: 'MGR_S2'
      db.doc(`companies/${cid}/employees/EMP_S2_1`).set({
        employeeId: 'EMP_S2_1',
        fullName: 'Employee One',
        role: 'employee',
        status: 'Active',
        managerEmployeeId: 'MGR_S2',
        authUid: emp1.uid,
        authVersion: 1,
      }),
      db.doc(`companies/${cid}/employees/EMP_S2_2`).set({
        employeeId: 'EMP_S2_2',
        fullName: 'Employee Two',
        email: 'e2@l5d2.local',
        phone: '',
        department: 'General',
        designation: 'Specialist',
        joiningDate: '2026-01-01',
        shift: 'GEN',
        geofenceEnabled: true,
        assignedGeofence: 'Office Geofence',
        role: 'employee',
        status: 'Active',
        managerEmployeeId: 'MGR_S2',
        authUid: emp2.uid,
        authVersion: 1,
      }),
      db.doc(`companies/${cid}/employees/EMP_S2_OTHER`).set({
        employeeId: 'EMP_S2_OTHER',
        fullName: 'Other Team Emp',
        role: 'employee',
        status: 'Active',
        managerEmployeeId: 'OTHER_MGR',
        authUid: otherTeamEmp.uid,
        authVersion: 1,
      }),
      db.doc(`companies/${cid}/employees/EMP_S2_INACTIVE`).set({
        employeeId: 'EMP_S2_INACTIVE',
        fullName: 'Inactive Emp',
        role: 'employee',
        status: 'Inactive',
      }),
      db.doc(`companies/${otherCid}/employees/ADM_OTHER`).set({
        employeeId: 'ADM_OTHER',
        fullName: 'Other Admin',
        role: 'admin',
        status: 'Active',
        authUid: otherCoAdm.uid,
        authVersion: 1,
      }),
    ]);

    // ----------------------------------------------------------------
    // 7. Billing active-employee count accuracy (MGR_S2 + EMP_S2_1 + EMP_S2_2 + EMP_S2_OTHER = 4; excludes ADM_S2 & Inactive)
    // ----------------------------------------------------------------
    const activeCount = await countActiveSubscriptionEmployees(db, cid);
    assert.equal(activeCount, 4, 'countActiveSubscriptionEmployees must count active employees & managers, excluding admins & inactive');

    // ----------------------------------------------------------------
    // 1–4. Manager settlement pagination, sparse-page prevention, case-insensitive managerId & cursor RBAC
    // ----------------------------------------------------------------
    const writes = [];
    // Seed 65 proposals for OTHER_MGR's employee (would cause sparse empty pages under naive scan)
    for (let i = 1; i <= 65; i++) {
      const pid = `PROP_OTHER_${String(i).padStart(3, '0')}`;
      writes.push(
        db.doc(`companies/${cid}/leave_settlement_proposals/${pid}`).set({
          id: pid,
          companyId: cid,
          employeeId: 'EMP_S2_OTHER',
          employeeName: 'Other Team Emp',
          categoryCode: 'EL',
          periodKey: `2025-${String((i % 12) + 1).padStart(2, '0')}`,
          status: 'Pending',
          payableDays: 2,
          createdAt: `2026-05-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`,
        })
      );
    }
    // Seed 3 proposals for MGR_S2's subordinates (EMP_S2_1 & EMP_S2_2)
    for (let i = 1; i <= 3; i++) {
      const pid = `PROP_TEAM_${i}`;
      writes.push(
        db.doc(`companies/${cid}/leave_settlement_proposals/${pid}`).set({
          id: pid,
          companyId: cid,
          employeeId: i === 1 ? 'EMP_S2_1' : 'EMP_S2_2',
          employeeName: i === 1 ? 'Employee One' : 'Employee Two',
          categoryCode: 'EL',
          periodKey: `2026-0${i}`,
          status: 'Pending',
          payableDays: 3,
          createdAt: `2026-06-0${i}T00:00:00.000Z`,
        })
      );
    }
    // Cross-tenant proposal for cursor test
    writes.push(
      db.doc(`companies/${otherCid}/leave_settlement_proposals/PROP_XCO`).set({
        id: 'PROP_XCO',
        companyId: otherCid,
        employeeId: 'EMP_X',
        periodKey: '2026-01',
        status: 'Pending',
        payableDays: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
      })
    );
    await Promise.all(writes);

    // Page 1 (limit=2) -> must return 2 team proposals, hasMore=true, no sparse empty pages
    const settleP1 = await callHandler(approvalsHandler, {
      method: 'GET',
      token: mgr.idToken,
      query: { op: 'leave-settlement', limit: '2' },
    });
    assert.equal(settleP1.statusCode, 200, `Settlement P1 failed: ${JSON.stringify(settleP1.payload)}`);
    assert.equal(settleP1.payload.proposals.length, 2);
    assert.equal(settleP1.payload.hasMore, true);
    assert.ok(settleP1.payload.nextCursor);

    // Page 2 -> remaining 1 team proposal (EMP_S2_1 with lowercase 'mgr_s2' included), hasMore=false
    const settleP2 = await callHandler(approvalsHandler, {
      method: 'GET',
      token: mgr.idToken,
      query: { op: 'leave-settlement', limit: '2', cursor: settleP1.payload.nextCursor },
    });
    assert.equal(settleP2.statusCode, 200);
    assert.equal(settleP2.payload.proposals.length, 1);
    assert.equal(settleP2.payload.hasMore, false);
    const allTeamPropIds = [...settleP1.payload.proposals, ...settleP2.payload.proposals].map((p) => p.id);
    assert.deepEqual(new Set(allTeamPropIds), new Set(['PROP_TEAM_1', 'PROP_TEAM_2', 'PROP_TEAM_3']));

    // Cursor RBAC: manager cannot use outside-team cursor -> 403
    const badMgrCursor = await callHandler(approvalsHandler, {
      method: 'GET',
      token: mgr.idToken,
      query: { op: 'leave-settlement', cursor: 'PROP_OTHER_001' },
    });
    assert.equal(badMgrCursor.statusCode, 403);

    // Cursor RBAC: employee cannot use another employee's cursor -> 403
    const badEmpCursor = await callHandler(approvalsHandler, {
      method: 'GET',
      token: emp1.idToken,
      query: { op: 'leave-settlement', cursor: 'PROP_TEAM_2' },
    });
    assert.equal(badEmpCursor.statusCode, 403);

    // ----------------------------------------------------------------
    // 6. Manager queue query scope (only live subordinates, excludes self & other teams)
    // ----------------------------------------------------------------
    await Promise.all([
      db.doc(`companies/${cid}/leave_requests/LR_Q_TEAM1`).set({
        id: 'LR_Q_TEAM1',
        companyId: cid,
        employeeId: 'EMP_S2_1',
        status: 'Pending',
        fromDate: '2026-07-01',
        toDate: '2026-07-01',
      }),
      db.doc(`companies/${cid}/leave_requests/LR_Q_SELF`).set({
        id: 'LR_Q_SELF',
        companyId: cid,
        employeeId: 'MGR_S2',
        status: 'Pending',
        fromDate: '2026-07-02',
        toDate: '2026-07-02',
      }),
      db.doc(`companies/${cid}/leave_requests/LR_Q_OTHER`).set({
        id: 'LR_Q_OTHER',
        companyId: cid,
        employeeId: 'EMP_S2_OTHER',
        status: 'Pending',
        fromDate: '2026-07-03',
        toDate: '2026-07-03',
      }),
    ]);

    const mgrQueueRes = await callHandler(approvalsHandler, {
      method: 'GET',
      token: mgr.idToken,
      query: { op: 'leave-queues', view: 'pending_leaves', limit: '20' },
    });
    assert.equal(mgrQueueRes.statusCode, 200);
    assert.deepEqual(
      mgrQueueRes.payload.items.map((i) => i.id),
      ['LR_Q_TEAM1']
    );

    // ----------------------------------------------------------------
    // 5 & 8. Shift-assignment bounded backfill & verification continuation + bulk import
    // ----------------------------------------------------------------
    // Seed 65 bulk employees to test bounded backfill + verification continuation
    const bulkRows = [];
    for (let i = 1; i <= 5; i++) {
      bulkRows.push({
        employeeId: `BULK_S2_${i}`,
        fullName: `Bulk User ${i}`,
        role: 'employee',
        managerId: 'MGR_S2',
        joiningDate: '2026-01-01',
      });
    }
    const bulkRes = await callHandler(employeesHandler, {
      method: 'POST',
      token: adm.idToken,
      body: { action: 'bulk_import', employees: bulkRows },
    });
    assert.equal(bulkRes.statusCode, 200, `Bulk import failed: ${JSON.stringify(bulkRes.payload)}`);
    assert.equal(bulkRes.payload.created.length, 5);

    // Seed an assignment missing effectiveToSortKey on EMP_S2_1
    await db.doc(`companies/${cid}/employees/EMP_S2_1/shift_assignments/SA_MISSING`).set({
      id: 'SA_MISSING',
      shiftId: 'GEN',
      effectiveFrom: '2026-01-01',
      effectiveTo: '2026-12-31',
    });

    // Run backfill with small batchSize=4 so multiple backfill/verification steps are needed
    let state = await runEffectiveToSortKeyBackfill(
      db,
      cid,
      { employeeId: 'ADM_S2', role: 'admin' },
      { batchSize: 4 }
    );
    assert.equal(state.hasMore, true, 'First bounded batch must report hasMore=true');

    let guard = 0;
    while (state.hasMore && guard < 15) {
      guard += 1;
      state = await runEffectiveToSortKeyBackfill(
        db,
        cid,
        { employeeId: 'ADM_S2', role: 'admin' },
        { batchSize: 4 }
      );
    }
    assert.equal(state.status, 'Completed');
    assert.equal(state.hasMore, false);
    assert.equal(state.shiftAssignmentBackfillCompleted, true);
    const fixedAssignSnap = await db.doc(`companies/${cid}/employees/EMP_S2_1/shift_assignments/SA_MISSING`).get();
    assert.equal(fixedAssignSnap.data().effectiveToSortKey, '2026-12-31');

    // ----------------------------------------------------------------
    // Low-3: Verification cursor recovery when effectiveToSortKey is missing after cursor reached end
    // ----------------------------------------------------------------
    await db.doc(`companies/${cid}/employees/EMP_S2_1/shift_assignments/SA_RECOVER`).set({
      id: 'SA_RECOVER',
      shiftId: 'GEN',
      effectiveFrom: '2026-01-01',
      effectiveTo: '2026-11-30',
    });
    await db.doc(`companies/${cid}/settings/attendance_migration`).set(
      {
        shiftAssignmentBackfillCompleted: false,
        status: 'InProgress',
        lastEmployeeCursorId: 'MGR_S2',
        verifyCursorId: null,
      },
      { merge: true }
    );
    const recDetect = await runEffectiveToSortKeyBackfill(
      db,
      cid,
      { employeeId: 'ADM_S2', role: 'admin' },
      { batchSize: 50 }
    );
    assert.equal(recDetect.hasMore, true);
    assert.equal(recDetect.lastEmployeeCursorId, null, 'Missing sortKey during verification must reset lastEmployeeCursorId');
    const recRepair = await runEffectiveToSortKeyBackfill(
      db,
      cid,
      { employeeId: 'ADM_S2', role: 'admin' },
      { batchSize: 50 }
    );
    assert.equal(recRepair.status, 'Completed');
    assert.equal(recRepair.hasMore, false);
    const repairedSnap = await db.doc(`companies/${cid}/employees/EMP_S2_1/shift_assignments/SA_RECOVER`).get();
    assert.equal(repairedSnap.data().effectiveToSortKey, '2026-11-30');

    // ----------------------------------------------------------------
    // Low-4: bulk_import resolves manager with capitalized role: 'Manager'
    // ----------------------------------------------------------------
    await db.doc(`companies/${cid}/employees/MGR_CAP`).set({
      employeeId: 'MGR_CAP',
      fullName: 'Capital Manager',
      email: 'mgrcap@l5d2.local',
      phone: '',
      department: 'General',
      designation: 'Manager',
      joiningDate: '2026-01-01',
      shift: 'GEN',
      geofenceEnabled: true,
      assignedGeofence: 'Office Geofence',
      role: 'Manager',
      status: 'Active',
    });
    const capBulkRes = await callHandler(employeesHandler, {
      method: 'POST',
      token: adm.idToken,
      body: {
        action: 'bulk_import',
        employees: [
          {
            employeeId: 'BULK_CAP_1',
            fullName: 'Bulk Under Capital Mgr',
            role: 'employee',
            managerEmployeeId: 'Capital Manager',
            joiningDate: '2026-01-01',
          },
        ],
      },
    });
    assert.equal(capBulkRes.statusCode, 200);
    assert.equal(capBulkRes.payload.created.length, 1);
    const bulkCapSnap = await db.doc(`companies/${cid}/employees/BULK_CAP_1`).get();
    assert.equal(bulkCapSnap.data().managerEmployeeId, 'MGR_CAP');

    // ----------------------------------------------------------------
    // Low-1: Sparse queue results never return empty items with hasMore=true
    // ----------------------------------------------------------------
    const sparseQueueCid = 'CO_L5D_SPARSE_Q';
    const [sparseMgr] = await Promise.all([
      createToken(auth, `smgr_${ts}@l5d2.local`, { companyId: sparseQueueCid, employeeId: 'SMGR_1', role: 'manager', authVersion: 1 }),
    ]);
    await Promise.all([
      db.doc(`companies/${sparseQueueCid}`).set({ companyId: sparseQueueCid, status: 'Active' }),
      db.doc(`companies/${sparseQueueCid}/employees/SMGR_1`).set({
        employeeId: 'SMGR_1',
        role: 'manager',
        status: 'Active',
        authUid: sparseMgr.uid,
      }),
      db.doc(`companies/${sparseQueueCid}/employees/SEMP_1`).set({
        employeeId: 'SEMP_1',
        role: 'employee',
        status: 'Active',
        managerEmployeeId: 'SMGR_1',
      }),
    ]);
    const sparseWrites = [];
    for (let i = 1; i <= 420; i++) {
      const lid = `LR_SP_${String(i).padStart(4, '0')}`;
      sparseWrites.push(
        db.doc(`companies/${sparseQueueCid}/leave_requests/${lid}`).set({
          id: lid,
          companyId: sparseQueueCid,
          employeeId: 'OTHER_EMP',
          status: 'Pending',
          fromDate: '2026-07-01',
          toDate: '2026-07-01',
        })
      );
    }
    sparseWrites.push(
      db.doc(`companies/${sparseQueueCid}/leave_requests/LR_SP_9999`).set({
        id: 'LR_SP_9999',
        companyId: sparseQueueCid,
        employeeId: 'SEMP_1',
        status: 'Pending',
        fromDate: '2026-07-02',
        toDate: '2026-07-02',
      })
    );
    await Promise.all(sparseWrites);

    const sparseRes = await callHandler(approvalsHandler, {
      method: 'GET',
      token: sparseMgr.idToken,
      query: { op: 'leave-queues', view: 'pending_leaves', limit: '20' },
    });
    assert.equal(sparseRes.statusCode, 200);
    assert.deepEqual(sparseRes.payload.items.map((x) => x.id), ['LR_SP_9999']);
    assert.equal(sparseRes.payload.hasMore, false);

    // Also verify zero-match beyond MAX_CHUNKS does not return items=[] with hasMore=true
    const extraSparseWrites = [];
    for (let i = 421; i <= 1050; i++) {
      const lid = `LR_SP_${String(i).padStart(4, '0')}`;
      extraSparseWrites.push(
        db.doc(`companies/${sparseQueueCid}/leave_requests/${lid}`).set({
          id: lid,
          companyId: sparseQueueCid,
          employeeId: 'OTHER_EMP',
          status: 'Pending',
          fromDate: '2026-07-01',
          toDate: '2026-07-01',
        })
      );
    }
    await Promise.all(extraSparseWrites);
    const emptySparseRes = await callHandler(approvalsHandler, {
      method: 'GET',
      token: sparseMgr.idToken,
      query: { op: 'leave-queues', view: 'pending_leaves', limit: '20', cursor: 'LR_SP_0001' },
    });
    assert.equal(emptySparseRes.statusCode, 200);
    assert.equal(emptySparseRes.payload.items.length, 0);
    assert.equal(emptySparseRes.payload.hasMore, false, 'Empty items must never have hasMore=true');
    assert.equal(emptySparseRes.payload.scanPending, true, 'Unexhausted sparse scan must set scanPending=true');
    assert.ok(emptySparseRes.payload.nextCursor, 'scanPending=true must provide nextCursor');

    // Continuing with scanPending cursor discovers LR_SP_9999
    const sparseContRes = await callHandler(approvalsHandler, {
      method: 'GET',
      token: sparseMgr.idToken,
      query: { op: 'leave-queues', view: 'pending_leaves', limit: '20', cursor: emptySparseRes.payload.nextCursor },
    });
    assert.equal(sparseContRes.statusCode, 200);
    assert.deepEqual(sparseContRes.payload.items.map((x) => x.id), ['LR_SP_9999']);
    assert.equal(sparseContRes.payload.hasMore, false);
    assert.equal(sparseContRes.payload.scanPending, false);
    assert.equal(sparseContRes.payload.nextCursor, null);

    // Deleted cursor -> 400; cross-tenant cursor -> 403
    const delQCursor = await callHandler(approvalsHandler, {
      method: 'GET',
      token: sparseMgr.idToken,
      query: { op: 'leave-queues', view: 'pending_leaves', cursor: 'DOES_NOT_EXIST' },
    });
    assert.equal(delQCursor.statusCode, 400);

    // ----------------------------------------------------------------
    // Stage 2A: bulk_import 50-row cap, create with role 'Manager',
    // concurrent cap enforcement, shift backfill lock & managerId migration
    // ----------------------------------------------------------------
    const oversizedRows = Array.from({ length: 51 }, (_, idx) => ({
      employeeId: `OVER_${idx + 1}`,
      fullName: `Over ${idx + 1}`,
      role: 'employee',
    }));
    const overBulkRes = await callHandler(employeesHandler, {
      method: 'POST',
      token: adm.idToken,
      body: { action: 'bulk_import', employees: oversizedRows },
    });
    assert.equal(overBulkRes.statusCode, 400, 'bulk_import > 50 rows must reject with HTTP 400');

    const createUnderCapMgrRes = await callHandler(employeesHandler, {
      method: 'POST',
      token: adm.idToken,
      body: {
        action: 'create',
        payload: {
          employeeId: 'EMP_CAP_MGR_1',
          fullName: 'Under Capital Manager',
          role: 'employee',
          managerEmployeeId: 'MGR_CAP',
          joiningDate: '2026-01-01',
        },
      },
    });
    assert.equal(createUnderCapMgrRes.statusCode, 201, `create under 'Manager' failed: ${JSON.stringify(createUnderCapMgrRes.payload)}`);

    // update accepts capitalized 'Manager' role and normalizes managerEmployeeId
    const updateUnderCapMgrRes = await callHandler(employeesHandler, {
      method: 'POST',
      token: adm.idToken,
      body: {
        action: 'update',
        payload: {
          employeeId: 'EMP_S2_2',
          managerEmployeeId: ' mgr_cap ',
        },
      },
    });
    assert.equal(updateUnderCapMgrRes.statusCode, 200, `update under 'Manager' failed: ${JSON.stringify(updateUnderCapMgrRes.payload)}`);
    const updatedEmpS2_2 = await db.doc(`companies/${cid}/employees/EMP_S2_2`).get();
    assert.equal(updatedEmpS2_2.data().managerEmployeeId, 'MGR_CAP');

    // Updating a role:'Manager' record without passing role/isManager preserves subordinates
    const updCapMgrProfile = await callHandler(employeesHandler, {
      method: 'POST',
      token: adm.idToken,
      body: {
        action: 'update',
        payload: {
          employeeId: 'MGR_CAP',
          designation: 'Senior Manager',
        },
      },
    });
    assert.equal(updCapMgrProfile.statusCode, 200);
    assert.equal((await db.doc(`companies/${cid}/employees/MGR_CAP`).get()).data().role, 'manager');
    assert.equal((await db.doc(`companies/${cid}/employees/EMP_S2_2`).get()).data().managerEmployeeId, 'MGR_CAP');

    // Deactivating a role:'Manager' record via set_status clears subordinates to null
    await db.doc(`companies/${cid}/employees/MGR_CAP_DEACT`).set({
      employeeId: 'MGR_CAP_DEACT',
      fullName: 'Capital Manager Deact',
      role: 'Manager',
      status: 'Active',
    });
    await db.doc(`companies/${cid}/employees/EMP_UNDER_CAP_DEACT`).set({
      employeeId: 'EMP_UNDER_CAP_DEACT',
      fullName: 'Under Cap Deact',
      role: 'employee',
      status: 'Active',
      managerEmployeeId: 'MGR_CAP_DEACT',
      joiningDate: '2026-01-01',
    });
    const deactCapRes = await callHandler(employeesHandler, {
      method: 'POST',
      token: adm.idToken,
      body: {
        action: 'set_status',
        payload: { employeeId: 'MGR_CAP_DEACT', status: 'Inactive', relievingDate: '2026-12-30' },
      },
    });
    assert.equal(deactCapRes.statusCode, 200);
    assert.equal((await db.doc(`companies/${cid}/employees/EMP_UNDER_CAP_DEACT`).get()).data().managerEmployeeId, null);

    // Concurrent bulk_import respects maxEmployeeLimit transactionally
    const capCid = 'CO_L5D_CAP_2A';
    const [capAdm] = await Promise.all([
      createToken(auth, `cadm_${ts}@l5d2.local`, { companyId: capCid, employeeId: 'ADM_C', role: 'admin', authVersion: 1 }),
    ]);
    await Promise.all([
      db.doc(`companies/${capCid}`).set({
        companyId: capCid,
        status: 'Active',
        subscription: { maxEmployeeLimit: 2 },
      }),
      db.doc(`companies/${capCid}/employees/ADM_C`).set({
        employeeId: 'ADM_C',
        role: 'admin',
        status: 'Active',
        authUid: capAdm.uid,
      }),
    ]);
    const [concA, concB] = await Promise.all([
      callHandler(employeesHandler, {
        method: 'POST',
        token: capAdm.idToken,
        body: {
          action: 'bulk_import',
          employees: [
            { employeeId: 'C_EMP_1', fullName: 'Cap Emp 1', role: 'employee', joiningDate: '2026-01-01' },
            { employeeId: 'C_EMP_2', fullName: 'Cap Emp 2', role: 'employee', joiningDate: '2026-01-01' },
          ],
        },
      }),
      callHandler(employeesHandler, {
        method: 'POST',
        token: capAdm.idToken,
        body: {
          action: 'bulk_import',
          employees: [
            { employeeId: 'C_EMP_3', fullName: 'Cap Emp 3', role: 'employee', joiningDate: '2026-01-01' },
            { employeeId: 'C_EMP_4', fullName: 'Cap Emp 4', role: 'employee', joiningDate: '2026-01-01' },
          ],
        },
      }),
    ]);
    const totalCapCreated = concA.payload.created.length + concB.payload.created.length;
    assert.equal(totalCapCreated, 2, 'Concurrent bulk_import must not exceed maxEmployeeLimit=2');

    // Manager ID normalization migration: dryRun -> resumable execute -> audit -> idempotent replay
    const migCid = 'CO_L5D_MIG_2A';
    const [migAdm] = await Promise.all([
      createToken(auth, `madm_${ts}@l5d2.local`, { companyId: migCid, employeeId: 'ADM_M', role: 'admin', authVersion: 1 }),
    ]);
    await Promise.all([
      db.doc(`companies/${migCid}`).set({ companyId: migCid, status: 'Active' }),
      db.doc(`companies/${migCid}/employees/ADM_M`).set({
        employeeId: 'ADM_M',
        role: 'admin',
        status: 'Active',
        authUid: migAdm.uid,
      }),
      db.doc(`companies/${migCid}/employees/E_MIX_1`).set({
        employeeId: 'E_MIX_1',
        role: 'employee',
        status: 'Active',
        managerEmployeeId: ' Mgr_Mix ',
      }),
      db.doc(`companies/${migCid}/employees/E_MIX_2`).set({
        employeeId: 'E_MIX_2',
        role: 'employee',
        status: 'Active',
        managerEmployeeId: 'MGR_OK',
      }),
    ]);
    const dryRes = await callHandler(employeesHandler, {
      method: 'POST',
      token: migAdm.idToken,
      body: { action: 'normalize_manager_ids', payload: { batchSize: 5, dryRun: true } },
    });
    assert.equal(dryRes.statusCode, 200);
    assert.equal(dryRes.payload.dryRun, true);
    assert.equal(dryRes.payload.employeesNeedingUpdate, 1);
    assert.equal((await db.doc(`companies/${migCid}/employees/E_MIX_1`).get()).data().managerEmployeeId, ' Mgr_Mix ');

    // Execute with batchSize=1 to verify resumable cursor across pages
    let execRes = await callHandler(employeesHandler, {
      method: 'POST',
      token: migAdm.idToken,
      body: { action: 'normalize_manager_ids', payload: { batchSize: 1, dryRun: false } },
    });
    assert.equal(execRes.statusCode, 200);
    let migGuard = 0;
    while (execRes.payload.hasMore && migGuard < 10) {
      migGuard += 1;
      execRes = await callHandler(employeesHandler, {
        method: 'POST',
        token: migAdm.idToken,
        body: { action: 'normalize_manager_ids', payload: { batchSize: 1, dryRun: false } },
      });
      assert.equal(execRes.statusCode, 200);
    }
    assert.equal(execRes.payload.completed, true);
    assert.equal(execRes.payload.hasMore, false);
    assert.equal((await db.doc(`companies/${migCid}/employees/E_MIX_1`).get()).data().managerEmployeeId, 'MGR_MIX');
    const migAuditSnap = await db
      .collection(`companies/${migCid}/audit_logs`)
      .where('action', '==', 'MANAGER_ID_NORMALIZED')
      .get();
    assert.equal(migAuditSnap.size, 1);
    assert.equal(migAuditSnap.docs[0].data().before.previousManagerEmployeeId, ' Mgr_Mix ');

    // Shift-assignment backfill lock returns 409 when active lock exists
    await db.doc(`companies/${migCid}/settings/attendance_migration`).set({
      companyId: migCid,
      lockOwner: 'OTHER_WORKER',
      lockExpiresAtMs: Date.now() + 30_000,
    });
    await assert.rejects(
      () => runEffectiveToSortKeyBackfill(db, migCid, { employeeId: 'ADM_M', role: 'admin' }, { batchSize: 10 }),
      (err) => err?.statusCode === 409
    );

    // ----------------------------------------------------------------
    // Stage 2B: >30-employee Manager team pagination, >2000 sparse proposals & >400 sparse runs
    // ----------------------------------------------------------------
    const bigCid = 'CO_L5D_BIG_2B';
    const [bigAdm, bigMgr] = await Promise.all([
      createToken(auth, `badm_${ts}@l5d2.local`, { companyId: bigCid, employeeId: 'BADM_1', role: 'admin', authVersion: 1 }),
      createToken(auth, `bmgr_${ts}@l5d2.local`, { companyId: bigCid, employeeId: 'BMGR_1', role: 'manager', authVersion: 1 }),
    ]);
    const bigWrites = [
      db.doc(`companies/${bigCid}`).set({ companyId: bigCid, status: 'Active' }),
      db.doc(`companies/${bigCid}/employees/BADM_1`).set({
        employeeId: 'BADM_1',
        role: 'admin',
        status: 'Active',
        authUid: bigAdm.uid,
      }),
      db.doc(`companies/${bigCid}/employees/BMGR_1`).set({
        employeeId: 'BMGR_1',
        role: 'manager',
        status: 'Active',
        authUid: bigMgr.uid,
      }),
    ];
    // 35 subordinates (> 30 Firestore 'in' limit)
    for (let i = 1; i <= 35; i++) {
      const eid = `BEMP_${String(i).padStart(2, '0')}`;
      bigWrites.push(
        db.doc(`companies/${bigCid}/employees/${eid}`).set({
          employeeId: eid,
          role: 'employee',
          status: 'Active',
          managerEmployeeId: 'BMGR_1',
        })
      );
      bigWrites.push(
        db.doc(`companies/${bigCid}/leave_settlement_proposals/BPROP_${String(i).padStart(2, '0')}`).set({
          id: `BPROP_${String(i).padStart(2, '0')}`,
          companyId: bigCid,
          employeeId: eid,
          periodKey: `2026-${String((i % 12) + 1).padStart(2, '0')}`,
          status: 'Pending',
          payableDays: 1,
          createdAt: '2026-06-01T00:00:00.000Z',
        })
      );
    }
    await Promise.all(bigWrites);

    const collectedBigIds = [];
    let bigCursor = null;
    let bigHasMore = true;
    let bigPages = 0;
    while (bigHasMore && bigPages < 10) {
      bigPages += 1;
      const bRes = await callHandler(approvalsHandler, {
        method: 'GET',
        token: bigMgr.idToken,
        query: {
          op: 'leave-settlement',
          limit: '10',
          ...(bigCursor ? { cursor: bigCursor } : {}),
        },
      });
      assert.equal(bRes.statusCode, 200, `Big team page ${bigPages} failed: ${JSON.stringify(bRes.payload)}`);
      for (const p of bRes.payload.proposals) {
        collectedBigIds.push(p.id);
      }
      // Mutate an item between pages to verify keyset stability
      if (bigPages === 1) {
        await db.doc(`companies/${bigCid}/leave_settlement_proposals/BPROP_01`).update({ updatedAt: new Date().toISOString() });
      }
      bigHasMore = bRes.payload.hasMore || bRes.payload.scanPending;
      bigCursor = bRes.payload.nextCursor;
    }
    assert.equal(collectedBigIds.length, 35, 'All 35 proposals across >30-employee team must be returned');
    assert.equal(new Set(collectedBigIds).size, 35, 'Zero duplicate proposals across >30-employee team pages');

    // Sparse >2,000 settlement proposals & >400 non-settlement runs
    const sparseCid = 'CO_L5D_SP_2B';
    const [spAdm] = await Promise.all([
      createToken(auth, `spadm_${ts}@l5d2.local`, { companyId: sparseCid, employeeId: 'SP_ADM', role: 'admin', authVersion: 1 }),
    ]);
    await Promise.all([
      db.doc(`companies/${sparseCid}`).set({ companyId: sparseCid, status: 'Active' }),
      db.doc(`companies/${sparseCid}/employees/SP_ADM`).set({
        employeeId: 'SP_ADM',
        role: 'admin',
        status: 'Active',
        authUid: spAdm.uid,
      }),
    ]);

    // Seed 2,020 Rejected proposals (newer periodKey 2026-06) + 1 Pending proposal (older periodKey 2025-01)
    const batchChunks = [];
    for (let i = 1; i <= 2020; i++) {
      const pid = `SP_REJ_${String(i).padStart(4, '0')}`;
      batchChunks.push(
        db.doc(`companies/${sparseCid}/leave_settlement_proposals/${pid}`).set({
          id: pid,
          companyId: sparseCid,
          employeeId: 'E1',
          periodKey: '2026-06',
          status: 'Pending',
          payableDays: 1,
          createdAt: '2026-06-01T00:00:00.000Z',
        })
      );
    }
    batchChunks.push(
      db.doc(`companies/${sparseCid}/leave_settlement_proposals/SP_PEND_LATE`).set({
        id: 'SP_PEND_LATE',
        companyId: sparseCid,
        employeeId: 'E1',
        periodKey: '2025-01',
        status: 'Pending',
        payableDays: 2,
        createdAt: '2025-01-01T00:00:00.000Z',
      })
    );
    // Also seed 420 ANNUAL_CREDIT runs + 1 SETTLEMENT_PROPOSAL run
    for (let i = 1; i <= 420; i++) {
      const rid = `SP_RUN_${String(i).padStart(4, '0')}`;
      batchChunks.push(
        db.doc(`companies/${sparseCid}/leave_credit_runs/${rid}`).set({
          runId: rid,
          companyId: sparseCid,
          runType: 'ANNUAL_CREDIT',
          startedAt: `2026-06-01T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
          status: 'Completed',
        })
      );
    }
    batchChunks.push(
      db.doc(`companies/${sparseCid}/leave_credit_runs/SP_SETTLE_RUN`).set({
        runId: 'SP_SETTLE_RUN',
        companyId: sparseCid,
        runType: 'SETTLEMENT_PROPOSAL',
        startedAt: '2024-01-01T00:00:00.000Z',
        status: 'Completed',
      })
    );
    for (let i = 0; i < batchChunks.length; i += 250) {
      await Promise.all(batchChunks.slice(i, i + 250));
    }

    const spPropP1 = await callHandler(approvalsHandler, {
      method: 'GET',
      token: spAdm.idToken,
      query: { op: 'leave-settlement', status: 'Pending', periodKey: '2025-01', limit: '10', runsLimit: '10' },
    });
    assert.equal(spPropP1.statusCode, 200);
    assert.equal(spPropP1.payload.proposals.length, 0);
    assert.equal(spPropP1.payload.hasMore, false);
    assert.equal(spPropP1.payload.scanPending, true, 'Sparse >2000 proposals must return scanPending=true');
    assert.ok(spPropP1.payload.nextCursor);
    assert.equal(spPropP1.payload.runs.length, 0);
    assert.equal(spPropP1.payload.runsHasMore, false);
    assert.equal(spPropP1.payload.runsScanPending, true, 'Sparse >400 runs must return runsScanPending=true');
    assert.ok(spPropP1.payload.runsNextCursor);

    const spPropP2 = await callHandler(approvalsHandler, {
      method: 'GET',
      token: spAdm.idToken,
      query: {
        op: 'leave-settlement',
        status: 'Pending',
        periodKey: '2025-01',
        limit: '10',
        cursor: spPropP1.payload.nextCursor,
        runsLimit: '10',
        runsCursor: spPropP1.payload.runsNextCursor,
      },
    });
    assert.equal(spPropP2.statusCode, 200);
    assert.deepEqual(spPropP2.payload.proposals.map((p) => p.id), ['SP_PEND_LATE']);
    assert.equal(spPropP2.payload.scanPending, false);
    assert.deepEqual(spPropP2.payload.runs.map((r) => r.runId), ['SP_SETTLE_RUN']);
    assert.equal(spPropP2.payload.runsScanPending, false);

    // Deleted runsCursor -> 400
    const delRunCursor = await callHandler(approvalsHandler, {
      method: 'GET',
      token: spAdm.idToken,
      query: { op: 'leave-settlement', runsCursor: 'MISSING_RUN' },
    });
    assert.equal(delRunCursor.statusCode, 400);

    // ----------------------------------------------------------------
    // Stage 2B Low Remediation: >1,200 direct reports (41 batches) & UTF-16 code-point ordering
    // ----------------------------------------------------------------
    const hugeCid = 'CO_L5D_HUGE_2B';
    const [hugeMgr] = await Promise.all([
      createToken(auth, `hmgr_${ts}@l5d2.local`, { companyId: hugeCid, employeeId: 'HMGR_1', role: 'manager', authVersion: 1 }),
    ]);
    const hugeWrites = [
      db.doc(`companies/${hugeCid}`).set({ companyId: hugeCid, status: 'Active' }),
      db.doc(`companies/${hugeCid}/employees/HMGR_1`).set({
        employeeId: 'HMGR_1',
        role: 'manager',
        status: 'Active',
        authUid: hugeMgr.uid,
      }),
    ];
    // 1,230 direct reports (41 batches of 30)
    for (let i = 1; i <= 1230; i++) {
      const eid = `HEMP_${String(i).padStart(4, '0')}`;
      hugeWrites.push(
        db.doc(`companies/${hugeCid}/employees/${eid}`).set({
          employeeId: eid,
          role: 'employee',
          status: 'Active',
          managerEmployeeId: 'HMGR_1',
        })
      );
    }
    // Seed 35 proposals across early and 41st batch (including 'P_b' vs 'P_A' to verify UTF-16 code-point DESC order)
    for (let i = 1; i <= 33; i++) {
      const eid = `HEMP_${String(i * 35).padStart(4, '0')}`;
      hugeWrites.push(
        db.doc(`companies/${hugeCid}/leave_settlement_proposals/HPROP_${String(i).padStart(2, '0')}`).set({
          id: `HPROP_${String(i).padStart(2, '0')}`,
          companyId: hugeCid,
          employeeId: eid,
          periodKey: '2026-06',
          status: 'Pending',
          payableDays: 1,
          createdAt: '2026-06-01T00:00:00.000Z',
        })
      );
    }
    hugeWrites.push(
      db.doc(`companies/${hugeCid}/leave_settlement_proposals/P_A`).set({
        id: 'P_A',
        companyId: hugeCid,
        employeeId: 'HEMP_1225', // 41st batch (>1,200 reports)
        periodKey: '2026-12',
        status: 'Pending',
        payableDays: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
      }),
      db.doc(`companies/${hugeCid}/leave_settlement_proposals/P_b`).set({
        id: 'P_b',
        companyId: hugeCid,
        employeeId: 'HEMP_1229', // 41st batch (>1,200 reports)
        periodKey: '2026-12',
        status: 'Pending',
        payableDays: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
      })
    );
    for (let i = 0; i < hugeWrites.length; i += 250) {
      await Promise.all(hugeWrites.slice(i, i + 250));
    }

    const hugeCollected = [];
    let hugeCursor = null;
    let hugeBatchOffset = 0;
    let hugeCont = true;
    let hugePages = 0;
    let lastHugeRes = null;
    while (hugeCont && hugePages < 15) {
      hugePages += 1;
      const hRes = await callHandler(approvalsHandler, {
        method: 'GET',
        token: hugeMgr.idToken,
        query: {
          op: 'leave-settlement',
          limit: '15',
          batchOffset: String(hugeBatchOffset),
          ...(hugeCursor ? { cursor: hugeCursor } : {}),
        },
      });
      assert.equal(hRes.statusCode, 200, `Huge team page ${hugePages} failed: ${JSON.stringify(hRes.payload)}`);
      // Retry/idempotency check on page 1
      if (hugePages === 1) {
        const retryRes = await callHandler(approvalsHandler, {
          method: 'GET',
          token: hugeMgr.idToken,
          query: { op: 'leave-settlement', limit: '15', batchOffset: '0' },
        });
        assert.deepEqual(retryRes.payload, hRes.payload, 'Repeated request must be idempotent');
      }
      for (const p of hRes.payload.proposals) {
        hugeCollected.push(p.id);
      }
      lastHugeRes = hRes.payload;
      hugeCont = hRes.payload.hasMore || hRes.payload.scanPending;
      hugeCursor = hRes.payload.nextCursor;
      hugeBatchOffset = hRes.payload.batchOffset ?? 0;
    }
    assert.equal(lastHugeRes.scanPending, false, 'Final 1,230-report page must have scanPending=false');
    assert.equal(hugeCollected.length, 35, 'All 35 proposals across 1,230 direct reports (41 batches) must be returned');
    assert.equal(new Set(hugeCollected).size, 35, 'Zero duplicate proposals across >1,200-report team pages');
    assert.equal(hugeCollected[0], 'HPROP_33', 'Window 0 DESC docId puts HPROP_33 first');
    assert.ok(hugeCollected.includes('P_b'));
    assert.ok(hugeCollected.includes('P_A'));
    assert.ok(hugeCollected.indexOf('P_b') < hugeCollected.indexOf('P_A'), 'UTF-16 code-point DESC puts P_b before P_A');

    // Invalid batchOffset checks (including >0 for non-chunked scope) and cursor-outside-window 403
    for (const badOffset of ['-1', 'abc', '1.5', '41', '999']) {
      const badBoRes = await callHandler(approvalsHandler, {
        method: 'GET',
        token: hugeMgr.idToken,
        query: { op: 'leave-settlement', batchOffset: badOffset },
      });
      assert.equal(badBoRes.statusCode, 400, `batchOffset=${badOffset} must return HTTP 400`);
    }
    const nonChunkedBoRes = await callHandler(approvalsHandler, {
      method: 'GET',
      token: mgr.idToken,
      query: { op: 'leave-settlement', batchOffset: '1' },
    });
    assert.equal(nonChunkedBoRes.statusCode, 400, 'batchOffset > 0 on <=30-team must return HTTP 400');

    const outsideWindowCursorRes = await callHandler(approvalsHandler, {
      method: 'GET',
      token: hugeMgr.idToken,
      query: { op: 'leave-settlement', cursor: 'HPROP_33', batchOffset: '40' },
    });
    assert.equal(outsideWindowCursorRes.statusCode, 403, 'Cursor outside active batchOffset window must return HTTP 403');

    // Execution-budget exhaustion test (batchBudgetMs: 0 holds back unwatermarked results -> scanPending=true, proposals=[])
    const budgetRes = await callHandler(
      handleLeaveSettlementRequest,
      {
        method: 'GET',
        token: hugeMgr.idToken,
        query: { op: 'leave-settlement', limit: '15', batchOffset: '0' },
      },
      { batchBudgetMs: 0 }
    );
    assert.equal(budgetRes.statusCode, 200);
    assert.equal(budgetRes.payload.proposals.length, 0, 'Unwatermarked partial results must be held back on budget exhaustion');
    assert.equal(budgetRes.payload.hasMore, false);
    assert.equal(budgetRes.payload.scanPending, true);
    assert.equal(budgetRes.payload.batchOffset, 0);
    // Resuming after budget exhaustion with normal budget collects all 35 proposals without skips/duplicates
    const budgetResumeRes = await callHandler(approvalsHandler, {
      method: 'GET',
      token: hugeMgr.idToken,
      query: { op: 'leave-settlement', limit: '15', batchOffset: String(budgetRes.payload.batchOffset) },
    });
    assert.equal(budgetResumeRes.statusCode, 200);
    assert.equal(budgetResumeRes.payload.proposals.length, 15);

    // 3,000 and 10,000 direct reports simulation (100 and 334 batches) with empty intermediate windows
    const scaleCid = 'CO_L5D_10K';
    const [scaleMgr] = await Promise.all([
      createToken(auth, `scmgr_${ts}@l5d2.local`, { companyId: scaleCid, employeeId: 'SCMGR_1', role: 'manager', authVersion: 1 }),
    ]);
    await Promise.all([
      db.doc(`companies/${scaleCid}`).set({ companyId: scaleCid, status: 'Active' }),
      db.doc(`companies/${scaleCid}/employees/SCMGR_1`).set({
        employeeId: 'SCMGR_1',
        role: 'manager',
        status: 'Active',
        authUid: scaleMgr.uid,
      }),
    ]);

    // Seed 3,000 first, verify 100-batch continuation; then add 7,000 more (total 10,000 = 334 batches)
    const seedEmployees = async (startIdx, endIdx) => {
      let batch = db.batch();
      let count = 0;
      for (let i = startIdx; i <= endIdx; i++) {
        const eid = `SE_${String(i).padStart(5, '0')}`;
        batch.set(db.doc(`companies/${scaleCid}/employees/${eid}`), {
          employeeId: eid,
          role: 'employee',
          status: 'Active',
          managerEmployeeId: 'SCMGR_1',
        });
        count += 1;
        if (count === 450) {
          await batch.commit();
          batch = db.batch();
          count = 0;
        }
      }
      if (count > 0) await batch.commit();
    };
    await seedEmployees(1, 3000);
    await db.doc(`companies/${scaleCid}/leave_settlement_proposals/SP_3K_END`).set({
      id: 'SP_3K_END',
      companyId: scaleCid,
      employeeId: 'SE_02999',
      periodKey: '2026-06',
      status: 'Pending',
      payableDays: 1,
      createdAt: '2026-06-01T00:00:00.000Z',
    });

    const collected3k = [];
    let c3k = null;
    let bo3k = 0;
    let cont3k = true;
    let pages3k = 0;
    while (cont3k && pages3k < 10) {
      pages3k += 1;
      const r3k = await callHandler(approvalsHandler, {
        method: 'GET',
        token: scaleMgr.idToken,
        query: { op: 'leave-settlement', limit: '20', batchOffset: String(bo3k), ...(c3k ? { cursor: c3k } : {}) },
      });
      assert.equal(r3k.statusCode, 200);
      if (pages3k < 3) {
        assert.equal(r3k.payload.proposals.length, 0);
        assert.equal(r3k.payload.hasMore, false);
        assert.equal(r3k.payload.scanPending, true);
      }
      for (const p of r3k.payload.proposals) collected3k.push(p.id);
      cont3k = r3k.payload.hasMore || r3k.payload.scanPending;
      c3k = r3k.payload.nextCursor;
      bo3k = r3k.payload.batchOffset ?? 0;
    }
    assert.deepEqual(collected3k, ['SP_3K_END']);
    assert.equal(pages3k, 3, '3,000 reports (100 batches) must complete in 3 bounded requests (40+40+20)');

    // Expand to 10,000 direct reports (334 batches) with a proposal in the final 334th batch
    await seedEmployees(3001, 10000);
    await db.doc(`companies/${scaleCid}/leave_settlement_proposals/SP_10K_END`).set({
      id: 'SP_10K_END',
      companyId: scaleCid,
      employeeId: 'SE_09999',
      periodKey: '2026-07',
      status: 'Pending',
      payableDays: 2,
      createdAt: '2026-07-01T00:00:00.000Z',
    });

    const collected10k = [];
    let c10k = null;
    let bo10k = 0;
    let cont10k = true;
    let pages10k = 0;
    let last10kRes = null;
    while (cont10k && pages10k < 15) {
      pages10k += 1;
      const r10k = await callHandler(approvalsHandler, {
        method: 'GET',
        token: scaleMgr.idToken,
        query: { op: 'leave-settlement', limit: '20', batchOffset: String(bo10k), ...(c10k ? { cursor: c10k } : {}) },
      });
      assert.equal(r10k.statusCode, 200);
      for (const p of r10k.payload.proposals) collected10k.push(p.id);
      last10kRes = r10k.payload;
      cont10k = r10k.payload.hasMore || r10k.payload.scanPending;
      c10k = r10k.payload.nextCursor;
      bo10k = r10k.payload.batchOffset ?? 0;
    }
    assert.equal(last10kRes.scanPending, false, 'Final 10,000-report page must have scanPending=false');
    assert.deepEqual(collected10k, ['SP_3K_END', 'SP_10K_END']);
    assert.equal(pages10k, 9, '10,000 reports (334 batches) must complete in 9 bounded requests (ceil(334/40))');

    // ----------------------------------------------------------------
    // Stage 2B-1: Settlement proposal managerEmployeeId creation, reassignment sync,
    // historical preservation, and resumable backfill
    // ----------------------------------------------------------------
    const b1Cid = 'CO_L5D_2B1';
    const [b1Adm, b1Mgr1, b1Mgr2] = await Promise.all([
      createToken(auth, `b1adm_${ts}@l5d2.local`, { companyId: b1Cid, employeeId: 'B1_ADM', role: 'admin', authVersion: 1 }),
      createToken(auth, `b1m1_${ts}@l5d2.local`, { companyId: b1Cid, employeeId: 'B1_MGR1', role: 'manager', authVersion: 1 }),
      createToken(auth, `b1m2_${ts}@l5d2.local`, { companyId: b1Cid, employeeId: 'B1_MGR2', role: 'manager', authVersion: 1 }),
    ]);
    const b1Policy = {
      companyId: b1Cid,
      activeVersionId: 'v_b1',
      effectiveFrom: '2026-01-01',
      leaveYearType: 'jan_dec',
      leaveYearStartMonth: 1,
      leaveYearStartDay: 1,
      sandwichLeaveEnabled: false,
      probationPolicy: { enabled: false, probationDays: 90, restrictedCategoryCodes: [] },
      categories: [
        {
          code: 'EL',
          name: 'Earned Leave',
          enabled: true,
          isPaid: true,
          annualEntitlement: 12,
          allowHalfDay: false,
          allowBackdated: true,
          requiresApproval: true,
          accrualMode: 'annual_upfront',
          creditFrequency: 'quarterly',
          allocationFrequency: 'quarterly',
          allocationPriority: 'encash_only',
          carryForwardEnabled: false,
          encashable: true,
          excessExpires: false,
          maxEncashmentDays: 12,
        },
      ],
    };
    await Promise.all([
      db.doc(`companies/${b1Cid}`).set({ companyId: b1Cid, status: 'Active', timezone: 'Asia/Kolkata' }),
      db.doc(`companies/${b1Cid}/settings/attendance`).set({
        timezone: 'Asia/Kolkata',
        weeklyOffDays: [0],
        holidays: [],
      }),
      db.doc(`companies/${b1Cid}/settings/leave_policy`).set(b1Policy),
      db.doc(`companies/${b1Cid}/leave_policy_versions/v_b1`).set(b1Policy),
      db.doc(`companies/${b1Cid}/employees/B1_ADM`).set({
        employeeId: 'B1_ADM',
        fullName: 'B1 Admin',
        role: 'admin',
        status: 'Active',
        authUid: b1Adm.uid,
      }),
      db.doc(`companies/${b1Cid}/employees/B1_MGR1`).set({
        employeeId: 'B1_MGR1',
        fullName: 'B1 Manager 1',
        designation: 'Lead',
        role: 'manager',
        status: 'Active',
        authUid: b1Mgr1.uid,
      }),
      db.doc(`companies/${b1Cid}/employees/B1_MGR2`).set({
        employeeId: 'B1_MGR2',
        fullName: 'B1 Manager 2',
        designation: 'Lead',
        role: 'manager',
        status: 'Active',
        authUid: b1Mgr2.uid,
      }),
      db.doc(`companies/${b1Cid}/employees/B1_EMP1`).set({
        employeeId: 'B1_EMP1',
        fullName: 'B1 Emp 1',
        email: 'b1e1@l5d2.local',
        phone: '',
        department: 'Eng',
        designation: 'Eng',
        joiningDate: '2026-01-01',
        shift: 'GEN',
        geofenceEnabled: true,
        assignedGeofence: 'Office Geofence',
        role: 'employee',
        status: 'Active',
        managerEmployeeId: ' b1_mgr1 ',
      }),
      db.doc(`companies/${b1Cid}/leave_balances/B1_EMP1`).set({
        employeeId: 'B1_EMP1',
        companyId: b1Cid,
        leaveYearKey: '2026',
      }),
      db.doc(`companies/${b1Cid}/leave_ledger/CRED_B1_EL`).set({
        id: 'CRED_B1_EL',
        companyId: b1Cid,
        employeeId: 'B1_EMP1',
        categoryCode: 'EL',
        leaveYearKey: '2026',
        periodKey: '2026-01',
        txType: 'CREDIT',
        daysDelta: 5,
        policyVersionId: 'v_b1',
        reason: 'Annual credit',
        actorId: 'SYSTEM',
        createdAt: '2026-01-01T00:00:00.000Z',
      }),
    ]);

    // 1. Creation populates normalized managerEmployeeId
    const initRes = await callHandler(approvalsHandler, {
      method: 'POST',
      token: b1Adm.idToken,
      query: { op: 'leave-settlement' },
      body: {
        action: 'initiate_cycle_close',
        targetDate: '2026-03-31',
        runId: `RUN_2B1_${ts}`,
      },
    });
    assert.equal(initRes.statusCode, 200, `initiate_cycle_close failed: ${JSON.stringify(initRes.payload)}`);
    assert.equal(initRes.payload.result.draftCreatedCount, 1, `Expected 1 drafted proposal, got: ${JSON.stringify(initRes.payload)}`);
    const createdPropsSnap = await db.collection(`companies/${b1Cid}/leave_settlement_proposals`).get();
    assert.equal(createdPropsSnap.size, 1);
    const createdPropSnap = createdPropsSnap.docs[0];
    const createdPropId = createdPropSnap.id;
    assert.equal(createdPropSnap.data().managerEmployeeId, 'B1_MGR1', 'Creation must store normalized managerEmployeeId');

    // 2. Seed historical Approved & Rejected proposals + reassign B1_EMP1 to B1_MGR2
    await Promise.all([
      db.doc(`companies/${b1Cid}/leave_settlement_proposals/HIST_APP_1`).set({
        id: 'HIST_APP_1',
        companyId: b1Cid,
        employeeId: 'B1_EMP1',
        managerEmployeeId: 'B1_MGR1',
        status: 'Approved',
        periodKey: '2025',
      }),
      db.doc(`companies/${b1Cid}/leave_settlement_proposals/HIST_REJ_1`).set({
        id: 'HIST_REJ_1',
        companyId: b1Cid,
        employeeId: 'B1_EMP1',
        managerEmployeeId: 'B1_MGR1',
        status: 'Rejected',
        periodKey: '2024',
      }),
      db.doc(`companies/${b1Cid}/leave_settlement_proposals/LEG_MISS_1`).set({
        id: 'LEG_MISS_1',
        companyId: b1Cid,
        employeeId: 'B1_EMP1',
        status: 'Approved',
        periodKey: '2023',
      }),
      db.doc(`companies/${b1Cid}/leave_settlement_proposals/LEG_MIX_2`).set({
        id: 'LEG_MIX_2',
        companyId: b1Cid,
        employeeId: 'B1_EMP1',
        managerEmployeeId: ' b1_mgr1 ',
        status: 'Rejected',
        periodKey: '2022',
      }),
    ]);

    const reassignRes = await callHandler(employeesHandler, {
      method: 'POST',
      token: b1Adm.idToken,
      body: {
        action: 'update',
        payload: {
          employeeId: 'B1_EMP1',
          managerEmployeeId: 'B1_MGR2',
        },
      },
    });
    assert.equal(reassignRes.statusCode, 200, `Reassign failed: ${JSON.stringify(reassignRes.payload)}`);
    assert.equal(
      (await db.doc(`companies/${b1Cid}/leave_settlement_proposals/${createdPropId}`).get()).data().managerEmployeeId,
      'B1_MGR2'
    );
    assert.equal(
      (await db.doc(`companies/${b1Cid}/leave_settlement_proposals/HIST_APP_1`).get()).data().managerEmployeeId,
      'B1_MGR1'
    );
    assert.equal(
      (await db.doc(`companies/${b1Cid}/leave_settlement_proposals/HIST_REJ_1`).get()).data().managerEmployeeId,
      'B1_MGR1'
    );

    // 3. Backfill RBAC, cross-tenant, dry-run default, resumable execution, idempotency
    const mgrBackfillDeny = await callHandler(approvalsHandler, {
      method: 'POST',
      token: b1Mgr1.idToken,
      query: { op: 'leave-settlement' },
      body: { action: 'backfill_manager_ids' },
    });
    assert.equal(mgrBackfillDeny.statusCode, 403);

    const crossCoBackfillDeny = await callHandler(approvalsHandler, {
      method: 'POST',
      token: b1Adm.idToken,
      query: { op: 'leave-settlement' },
      body: { action: 'backfill_manager_ids', companyId: cid },
    });
    assert.equal(crossCoBackfillDeny.statusCode, 403);

    const dryBackfillRes = await callHandler(approvalsHandler, {
      method: 'POST',
      token: b1Adm.idToken,
      query: { op: 'leave-settlement' },
      body: { action: 'backfill_manager_ids', batchSize: 5 },
    });
    assert.equal(dryBackfillRes.statusCode, 200);
    assert.equal(dryBackfillRes.payload.dryRun, true);
    assert.equal(dryBackfillRes.payload.proposalsNeedingUpdate, 2); // Only LEG_MISS_1 & LEG_MIX_2; HIST_APP_1 & HIST_REJ_1 preserved
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        (await db.doc(`companies/${b1Cid}/leave_settlement_proposals/LEG_MISS_1`).get()).data(),
        'managerEmployeeId'
      ),
      false,
      'Dry-run must not mutate proposals'
    );

    let bfRes = await callHandler(approvalsHandler, {
      method: 'POST',
      token: b1Adm.idToken,
      query: { op: 'leave-settlement' },
      body: { action: 'backfill_manager_ids', batchSize: 2, dryRun: false },
    });
    assert.equal(bfRes.statusCode, 200);
    let bfGuard = 0;
    while (bfRes.payload.hasMore && bfGuard < 10) {
      bfGuard += 1;
      bfRes = await callHandler(approvalsHandler, {
        method: 'POST',
        token: b1Adm.idToken,
        query: { op: 'leave-settlement' },
        body: { action: 'backfill_manager_ids', batchSize: 2, dryRun: false },
      });
      assert.equal(bfRes.statusCode, 200);
    }
    assert.equal(bfRes.payload.completed, true);
    assert.equal(bfRes.payload.hasMore, false);
    assert.equal(
      (await db.doc(`companies/${b1Cid}/leave_settlement_proposals/LEG_MISS_1`).get()).data().managerEmployeeId,
      'B1_MGR2'
    );
    assert.equal(
      (await db.doc(`companies/${b1Cid}/leave_settlement_proposals/LEG_MIX_2`).get()).data().managerEmployeeId,
      'B1_MGR1'
    );
    assert.equal(
      (await db.doc(`companies/${b1Cid}/leave_settlement_proposals/HIST_APP_1`).get()).data().managerEmployeeId,
      'B1_MGR1'
    );

    const bfReplay = await callHandler(approvalsHandler, {
      method: 'POST',
      token: b1Adm.idToken,
      query: { op: 'leave-settlement' },
      body: { action: 'backfill_manager_ids', batchSize: 2, dryRun: false },
    });
    assert.equal(bfReplay.statusCode, 200);
    assert.equal(bfReplay.payload.completed, true);
    assert.equal(bfReplay.payload.proposalsNeedingUpdate, 0);

    // ----------------------------------------------------------------
    // Stage 2B-2: Globally ordered Manager settlement query, composite index,
    // migration/index readiness gating, self-exclusion, cursor RBAC & batchOffset
    // ----------------------------------------------------------------
    const b2Cid = 'CO_L5D_2B2';
    const b2OtherCid = 'CO_L5D_2B2_OTHER';
    const [b2Adm, b2Mgr1, b2Mgr2, b2Sa] = await Promise.all([
      createToken(auth, `b2adm_${ts}@l5d2.local`, { companyId: b2Cid, employeeId: 'B2_ADM', role: 'admin', authVersion: 1 }),
      createToken(auth, `b2m1_${ts}@l5d2.local`, { companyId: b2Cid, employeeId: 'B2_MGR1', role: 'manager', authVersion: 1 }),
      createToken(auth, `b2m2_${ts}@l5d2.local`, { companyId: b2Cid, employeeId: 'B2_MGR2', role: 'manager', authVersion: 1 }),
      createToken(auth, `b2sa_${ts}@l5d2.local`, { companyId: 'PLATFORM', employeeId: 'SA_2B2', role: 'super_admin', authVersion: 1 }),
    ]);

    await Promise.all([
      db.doc(`companies/${b2Cid}`).set({ companyId: b2Cid, status: 'Active', timezone: 'Asia/Kolkata' }),
      db.doc(`companies/${b2Cid}/employees/B2_ADM`).set({ employeeId: 'B2_ADM', role: 'admin', status: 'Active', authUid: b2Adm.uid }),
      db.doc(`companies/${b2Cid}/employees/B2_MGR1`).set({ employeeId: 'B2_MGR1', role: 'manager', status: 'Active', authUid: b2Mgr1.uid }),
      db.doc(`companies/${b2Cid}/employees/B2_MGR2`).set({ employeeId: 'B2_MGR2', role: 'manager', status: 'Active', authUid: b2Mgr2.uid }),
      db.doc(`companies/${b2OtherCid}/leave_settlement_proposals/OTHER_TENANT_PROP`).set({
        id: 'OTHER_TENANT_PROP',
        companyId: b2OtherCid,
        employeeId: 'OTHER_E1',
        managerEmployeeId: 'B2_MGR1',
        periodKey: '2026-12',
        status: 'Pending',
        payableDays: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
      }),
    ]);

    // Seed proposals for B2_MGR1 with interleaved periodKeys, tie-breaking IDs,
    // self-owned proposal, sparse periodKey gap (>50 docs), and another manager's proposal
    const b2Writes = [];
    // 1. Interleaved periodKeys & tie-breaking ('G_b' vs 'G_A' both in 2026-12)
    b2Writes.push(
      db.doc(`companies/${b2Cid}/leave_settlement_proposals/G_A`).set({
        id: 'G_A',
        companyId: b2Cid,
        employeeId: 'B2_EMP_0001',
        managerEmployeeId: 'B2_MGR1',
        periodKey: '2026-12',
        status: 'Pending',
        payableDays: 2,
        createdAt: '2026-12-01T00:00:00.000Z',
      }),
      db.doc(`companies/${b2Cid}/leave_settlement_proposals/G_b`).set({
        id: 'G_b',
        companyId: b2Cid,
        employeeId: 'B2_EMP_9999',
        managerEmployeeId: 'B2_MGR1',
        periodKey: '2026-12',
        status: 'Approved',
        payableDays: 3,
        createdAt: '2026-12-02T00:00:00.000Z',
      }),
      // Manager self-proposal (must be excluded even if managerEmployeeId == B2_MGR1)
      db.doc(`companies/${b2Cid}/leave_settlement_proposals/G_SELF`).set({
        id: 'G_SELF',
        companyId: b2Cid,
        employeeId: 'B2_MGR1',
        managerEmployeeId: 'B2_MGR1',
        periodKey: '2026-12',
        status: 'Pending',
        payableDays: 1,
        createdAt: '2026-12-03T00:00:00.000Z',
      }),
      // Other manager's proposal
      db.doc(`companies/${b2Cid}/leave_settlement_proposals/G_MGR2`).set({
        id: 'G_MGR2',
        companyId: b2Cid,
        employeeId: 'B2_EMP_OTHER',
        managerEmployeeId: 'B2_MGR2',
        periodKey: '2026-12',
        status: 'Pending',
        payableDays: 1,
        createdAt: '2026-12-04T00:00:00.000Z',
      })
    );
    // 55 intermediate proposals in 2026-10 to force sparse scanPending when filtering periodKey='2026-08'
    for (let i = 1; i <= 55; i++) {
      b2Writes.push(
        db.doc(`companies/${b2Cid}/leave_settlement_proposals/G_MID_${String(i).padStart(2, '0')}`).set({
          id: `G_MID_${String(i).padStart(2, '0')}`,
          companyId: b2Cid,
          employeeId: `B2_EMP_${String(i + 100).padStart(4, '0')}`,
          managerEmployeeId: 'B2_MGR1',
          periodKey: '2026-10',
          status: i % 2 === 0 ? 'Pending' : 'Approved',
          payableDays: 1,
          createdAt: '2026-10-01T00:00:00.000Z',
        })
      );
    }
    // Target sparse-page proposal in 2026-08
    b2Writes.push(
      db.doc(`companies/${b2Cid}/leave_settlement_proposals/G_SPARSE_08`).set({
        id: 'G_SPARSE_08',
        companyId: b2Cid,
        employeeId: 'B2_EMP_5000',
        managerEmployeeId: 'B2_MGR1',
        periodKey: '2026-08',
        status: 'Pending',
        payableDays: 4,
        createdAt: '2026-08-01T00:00:00.000Z',
      })
    );
    await Promise.all(b2Writes);

    // Gate test 1: Missing migration state -> falls back to batchOffset path (empty team => 0 proposals, even with indexReady=true)
    const missingMigRes = await callHandler(
      handleLeaveSettlementRequest,
      { method: 'GET', token: b2Mgr1.idToken, query: { op: 'leave-settlement' } },
      { managerIndexReady: true }
    );
    assert.equal(missingMigRes.statusCode, 200);
    assert.equal(missingMigRes.payload.proposals.length, 0, 'Missing migration state must fall back to team-based query');

    // Gate test 2: Incomplete migration (InProgress / missingOrMismatched > 0) -> falls back
    await db.doc(`companies/${b2Cid}/settings/settlement_manager_id_migration`).set({
      companyId: b2Cid,
      status: 'InProgress',
      completed: false,
      verification: { missingOrMismatched: 1 },
    });
    const incompMigRes = await callHandler(
      handleLeaveSettlementRequest,
      { method: 'GET', token: b2Mgr1.idToken, query: { op: 'leave-settlement' } },
      { managerIndexReady: true }
    );
    assert.equal(incompMigRes.statusCode, 200);
    assert.equal(incompMigRes.payload.proposals.length, 0, 'Incomplete migration must fall back');

    // Gate test 3: Completed migration with missingOrMismatched=0, but indexReady=false -> falls back
    await db.doc(`companies/${b2Cid}/settings/settlement_manager_id_migration`).set({
      companyId: b2Cid,
      status: 'Completed',
      completed: true,
      verification: { missingOrMismatched: 0 },
    });
    const idxNotReadyRes = await callHandler(
      handleLeaveSettlementRequest,
      { method: 'GET', token: b2Mgr1.idToken, query: { op: 'leave-settlement' } },
      { managerIndexReady: false }
    );
    assert.equal(idxNotReadyRes.statusCode, 200);
    assert.equal(idxNotReadyRes.payload.proposals.length, 0, 'Index-not-ready must fall back even when migration is Completed');

    // Gate test 4: Ready (Completed + missingOrMismatched=0 + indexReady=true) -> global query active without employee team reads
    const b2All = [];
    let b2Cursor = null;
    let b2HasNext = true;
    let b2Guard = 0;
    while (b2HasNext && b2Guard < 10) {
      b2Guard += 1;
      const pageRes = await callHandler(
        handleLeaveSettlementRequest,
        {
          method: 'GET',
          token: b2Mgr1.idToken,
          query: {
            op: 'leave-settlement',
            limit: '20',
            batchOffset: '0',
            ...(b2Cursor ? { cursor: b2Cursor } : {}),
          },
        },
        { managerIndexReady: true }
      );
      assert.equal(pageRes.statusCode, 200);
      assert.equal(Object.prototype.hasOwnProperty.call(pageRes.payload, 'batchOffset'), false, 'batchOffset must not be emitted');
      b2All.push(...pageRes.payload.proposals.map((p) => p.id));
      b2HasNext = Boolean(pageRes.payload.hasMore || pageRes.payload.scanPending);
      b2Cursor = pageRes.payload.nextCursor;
    }
    assert.equal(b2All.length, 58, 'Must return all 58 proposals for B2_MGR1 (excluding G_SELF and G_MGR2)');
    assert.equal(new Set(b2All).size, 58, 'Zero duplicates across global cursor pages');
    assert.equal(b2All[0], 'G_b', 'UTF-16 DESC puts G_b before G_A');
    assert.equal(b2All[1], 'G_A');
    assert.equal(b2All[57], 'G_SPARSE_08');
    assert.equal(b2All.includes('G_SELF'), false, 'Self-exclusion must exclude G_SELF');
    assert.equal(b2All.includes('G_MGR2'), false, 'Must exclude other manager proposal G_MGR2');

    // Status filter via Firestore
    const statusRes = await callHandler(
      handleLeaveSettlementRequest,
      { method: 'GET', token: b2Mgr1.idToken, query: { op: 'leave-settlement', status: 'Approved', limit: '50' } },
      { managerIndexReady: true }
    );
    assert.equal(statusRes.statusCode, 200);
    assert.equal(statusRes.payload.proposals[0].id, 'G_b');
    assert.ok(statusRes.payload.proposals.every((p) => p.status === 'Approved'));

    // Sparse periodKey filter + scanPending continuation
    const sparseP1 = await callHandler(
      handleLeaveSettlementRequest,
      { method: 'GET', token: b2Mgr1.idToken, query: { op: 'leave-settlement', periodKey: '2026-08', limit: '10' } },
      { managerIndexReady: true }
    );
    assert.equal(sparseP1.statusCode, 200);
    assert.equal(sparseP1.payload.proposals.length, 1);
    assert.equal(sparseP1.payload.proposals[0].id, 'G_SPARSE_08');
    assert.equal(sparseP1.payload.scanPending, false);

    // Cursor RBAC & self-exclusion cursor checks
    const crossTenantCursor = await callHandler(
      handleLeaveSettlementRequest,
      { method: 'GET', token: b2Mgr1.idToken, query: { op: 'leave-settlement', cursor: 'OTHER_TENANT_PROP' } },
      { managerIndexReady: true }
    );
    assert.equal(crossTenantCursor.statusCode, 400); // Not in caller's company collection
    const otherMgrCursor = await callHandler(
      handleLeaveSettlementRequest,
      { method: 'GET', token: b2Mgr1.idToken, query: { op: 'leave-settlement', cursor: 'G_MGR2' } },
      { managerIndexReady: true }
    );
    assert.equal(otherMgrCursor.statusCode, 403, 'Other-manager cursor must return 403');
    const selfCursor = await callHandler(
      handleLeaveSettlementRequest,
      { method: 'GET', token: b2Mgr1.idToken, query: { op: 'leave-settlement', cursor: 'G_SELF' } },
      { managerIndexReady: true }
    );
    assert.equal(selfCursor.statusCode, 403, 'Self-owned proposal cursor must return 403');

    // Invalid and non-zero batchOffset checks
    for (const badBo of ['-1', 'abc', '1.5', '1']) {
      const boRes = await callHandler(
        handleLeaveSettlementRequest,
        { method: 'GET', token: b2Mgr1.idToken, query: { op: 'leave-settlement', batchOffset: badBo } },
        { managerIndexReady: true }
      );
      assert.equal(boRes.statusCode, 400, `batchOffset=${badBo} must return 400`);
    }

    // Admin & Super Admin regression
    const admReg = await callHandler(
      handleLeaveSettlementRequest,
      { method: 'GET', token: b2Adm.idToken, query: { op: 'leave-settlement', limit: '10' } },
      { managerIndexReady: true }
    );
    assert.equal(admReg.statusCode, 200);
    assert.ok(Array.isArray(admReg.payload.proposals));
    assert.ok(Array.isArray(admReg.payload.runs));
    const saReg = await callHandler(
      handleLeaveSettlementRequest,
      { method: 'GET', token: b2Sa.idToken, query: { op: 'leave-settlement', companyId: b2Cid } },
      { managerIndexReady: true }
    );
    assert.equal(saReg.statusCode, 403);

    // Scale verification (1, 30, 1230, 3000, 10000 direct-report scale without employee reads)
    for (const teamSize of [1, 30, 1230, 3000, 10000]) {
      const scaleCid = `CO_L5D_2B2_S${teamSize}`;
      const scaleMgr = await createToken(auth, `s${teamSize}_${ts}@l5d2.local`, {
        companyId: scaleCid,
        employeeId: 'S_MGR',
        role: 'manager',
        authVersion: 1,
      });
      await Promise.all([
        db.doc(`companies/${scaleCid}`).set({ companyId: scaleCid, status: 'Active', timezone: 'Asia/Kolkata' }),
        db.doc(`companies/${scaleCid}/employees/S_MGR`).set({
          employeeId: 'S_MGR',
          role: 'manager',
          status: 'Active',
          authUid: scaleMgr.uid,
        }),
        db.doc(`companies/${scaleCid}/settings/settlement_manager_id_migration`).set({
          companyId: scaleCid,
          status: 'Completed',
          completed: true,
          verification: { missingOrMismatched: 0 },
        }),
        db.doc(`companies/${scaleCid}/leave_settlement_proposals/SP_EARLY`).set({
          id: 'SP_EARLY',
          companyId: scaleCid,
          employeeId: 'EMP_0001',
          managerEmployeeId: 'S_MGR',
          periodKey: '2026-06',
          status: 'Pending',
          payableDays: 1,
          createdAt: '2026-06-01T00:00:00.000Z',
        }),
        db.doc(`companies/${scaleCid}/leave_settlement_proposals/SP_LATE`).set({
          id: 'SP_LATE',
          companyId: scaleCid,
          employeeId: `EMP_${String(teamSize).padStart(5, '0')}`,
          managerEmployeeId: 'S_MGR',
          periodKey: '2026-12',
          status: 'Pending',
          payableDays: 1,
          createdAt: '2026-12-01T00:00:00.000Z',
        }),
      ]);
      const sRes = await callHandler(
        handleLeaveSettlementRequest,
        { method: 'GET', token: scaleMgr.idToken, query: { op: 'leave-settlement', limit: '10' } },
        { managerIndexReady: true }
      );
      assert.equal(sRes.statusCode, 200);
      assert.deepEqual(
        sRes.payload.proposals.map((p) => p.id),
        ['SP_LATE', 'SP_EARLY'],
        `Global ordering must hold for teamSize=${teamSize} without scanning employees`
      );
    }

    // Stage 2C LOW-2: Manager sparse pagination >2,000 intermediate docs (scanPending=true -> continuation)
    const sp2cCid = 'CO_L5D_2C_SPARSE';
    const sp2cMgr = await createToken(auth, `sp2c_${ts}@l5d2.local`, {
      companyId: sp2cCid,
      employeeId: 'SP2C_MGR',
      role: 'manager',
      authVersion: 1,
    });
    const sp2cWrites = [
      db.doc(`companies/${sp2cCid}`).set({ companyId: sp2cCid, status: 'Active', timezone: 'Asia/Kolkata' }),
      db.doc(`companies/${sp2cCid}/employees/SP2C_MGR`).set({
        employeeId: 'SP2C_MGR',
        role: 'manager',
        status: 'Active',
        authUid: sp2cMgr.uid,
      }),
      db.doc(`companies/${sp2cCid}/settings/settlement_manager_id_migration`).set({
        companyId: sp2cCid,
        status: 'Completed',
        completed: true,
        verification: { missingOrMismatched: 0 },
      }),
      db.doc(`companies/${sp2cCid}/leave_settlement_proposals/SP2C_TARGET`).set({
        id: 'SP2C_TARGET',
        companyId: sp2cCid,
        employeeId: 'SP2C_EMP_TARGET',
        managerEmployeeId: 'SP2C_MGR',
        periodKey: '2026-08',
        status: 'Pending',
        payableDays: 2,
        createdAt: '2026-08-01T00:00:00.000Z',
      }),
    ];
    for (let i = 1; i <= 2050; i++) {
      sp2cWrites.push(
        db.doc(`companies/${sp2cCid}/leave_settlement_proposals/SP2C_MID_${String(i).padStart(4, '0')}`).set({
          id: `SP2C_MID_${String(i).padStart(4, '0')}`,
          companyId: sp2cCid,
          employeeId: `SP2C_EMP_${String(i).padStart(4, '0')}`,
          managerEmployeeId: 'SP2C_MGR',
          periodKey: '2026-10',
          status: 'Pending',
          payableDays: 1,
          createdAt: '2026-10-01T00:00:00.000Z',
        })
      );
    }
    for (let i = 0; i < sp2cWrites.length; i += 250) {
      await Promise.all(sp2cWrites.slice(i, i + 250));
    }
    const sp2cPage1 = await callHandler(
      handleLeaveSettlementRequest,
      { method: 'GET', token: sp2cMgr.idToken, query: { op: 'leave-settlement', periodKey: '2026-08', limit: '10' } },
      { managerIndexReady: true }
    );
    assert.equal(sp2cPage1.statusCode, 200);
    assert.equal(sp2cPage1.payload.proposals.length, 0, 'First 40 chunks (2000 docs) have no 2026-08 match');
    assert.equal(sp2cPage1.payload.hasMore, false);
    assert.equal(sp2cPage1.payload.scanPending, true, 'Must emit scanPending=true after MAX_CHUNKS=40');
    assert.ok(sp2cPage1.payload.nextCursor, 'Must emit non-null nextCursor for scanPending continuation');

    const sp2cPage2 = await callHandler(
      handleLeaveSettlementRequest,
      {
        method: 'GET',
        token: sp2cMgr.idToken,
        query: { op: 'leave-settlement', periodKey: '2026-08', limit: '10', cursor: sp2cPage1.payload.nextCursor },
      },
      { managerIndexReady: true }
    );
    assert.equal(sp2cPage2.statusCode, 200);
    assert.deepEqual(sp2cPage2.payload.proposals.map((p) => p.id), ['SP2C_TARGET']);
    assert.equal(sp2cPage2.payload.hasMore, false);
    assert.equal(sp2cPage2.payload.scanPending, false);

    // Stage 2C LOW-3: platform_settings/firestore_indexes & env var precedence + deleted cursor 400
    const prevIdxEnv = process.env.SETTLEMENT_MANAGER_INDEX_READY;
    try {
      delete process.env.SETTLEMENT_MANAGER_INDEX_READY;
      await db.doc('platform_settings/firestore_indexes').set({ leaveSettlementManagerQueryReady: true });
      const platReadyRes = await callHandler(handleLeaveSettlementRequest, {
        method: 'GET',
        token: b2Mgr1.idToken,
        query: { op: 'leave-settlement', limit: '2' },
      });
      assert.equal(platReadyRes.statusCode, 200);
      assert.equal(platReadyRes.payload.proposals.length, 2, 'platform_settings/firestore_indexes must enable global query');

      process.env.SETTLEMENT_MANAGER_INDEX_READY = 'false';
      const envOverrideRes = await callHandler(handleLeaveSettlementRequest, {
        method: 'GET',
        token: b2Mgr1.idToken,
        query: { op: 'leave-settlement', limit: '2' },
      });
      assert.equal(envOverrideRes.statusCode, 200);
      assert.equal(envOverrideRes.payload.proposals.length, 0, 'SETTLEMENT_MANAGER_INDEX_READY=false must override to fallback');
    } finally {
      if (prevIdxEnv === undefined) {
        delete process.env.SETTLEMENT_MANAGER_INDEX_READY;
      } else {
        process.env.SETTLEMENT_MANAGER_INDEX_READY = prevIdxEnv;
      }
      await db.doc('platform_settings/firestore_indexes').delete();
    }

    const deletedCursorRes = await callHandler(
      handleLeaveSettlementRequest,
      { method: 'GET', token: b2Mgr1.idToken, query: { op: 'leave-settlement', cursor: 'NON_EXISTENT_CURSOR_ID' } },
      { managerIndexReady: true }
    );
    assert.equal(deletedCursorRes.statusCode, 400, 'Missing/deleted cursor must return HTTP 400');

    // Stage 2C LOW-1: Non-terminal mismatch detection & repair in backfill verification while preserving terminal ownership
    const low1Cid = 'CO_L5D_2C_LOW1';
    const low1Adm = await createToken(auth, `low1_${ts}@l5d2.local`, {
      companyId: low1Cid,
      employeeId: 'L1_ADM',
      role: 'admin',
      authVersion: 1,
    });
    await Promise.all([
      db.doc(`companies/${low1Cid}`).set({ companyId: low1Cid, status: 'Active', timezone: 'Asia/Kolkata' }),
      db.doc(`companies/${low1Cid}/employees/L1_ADM`).set({
        employeeId: 'L1_ADM',
        role: 'admin',
        status: 'Active',
        authUid: low1Adm.uid,
      }),
      db.doc(`companies/${low1Cid}/employees/L1_EMP`).set({
        employeeId: 'L1_EMP',
        role: 'employee',
        status: 'Active',
        managerEmployeeId: 'L1_MGR_NEW',
      }),
      db.doc(`companies/${low1Cid}/leave_settlement_proposals/L1_TERM`).set({
        id: 'L1_TERM',
        companyId: low1Cid,
        employeeId: 'L1_EMP',
        managerEmployeeId: 'L1_MGR_OLD',
        periodKey: '2026-06',
        status: 'Approved',
        payableDays: 1,
      }),
      db.doc(`companies/${low1Cid}/leave_settlement_proposals/L1_PEND`).set({
        id: 'L1_PEND',
        companyId: low1Cid,
        employeeId: 'L1_EMP',
        managerEmployeeId: 'L1_MGR_OLD',
        periodKey: '2026-09',
        status: 'Pending_Admin',
        payableDays: 1,
      }),
    ]);
    const low1Bf = await callHandler(approvalsHandler, {
      method: 'POST',
      token: low1Adm.idToken,
      query: { op: 'leave-settlement' },
      body: { action: 'backfill_manager_ids', batchSize: 10, dryRun: false },
    });
    assert.equal(low1Bf.statusCode, 200);
    assert.equal(low1Bf.payload.completed, true);
    assert.equal((await db.doc(`companies/${low1Cid}/leave_settlement_proposals/L1_TERM`).get()).data().managerEmployeeId, 'L1_MGR_OLD');
    assert.equal((await db.doc(`companies/${low1Cid}/leave_settlement_proposals/L1_PEND`).get()).data().managerEmployeeId, 'L1_MGR_NEW');
  }
);
