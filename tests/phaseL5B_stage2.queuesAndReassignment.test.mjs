import test from 'node:test';
import assert from 'node:assert/strict';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const approvalActionHandler = jiti('../api/approvals/action.ts').default;
const employeesHandler = jiti('../api/admin/employees.ts').default;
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

async function callHandler(handler, { method = 'POST', token, query = {}, body = {} }) {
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
  'L5-B.3 Stage 2 Emulator: >62d pending cancellation queue, RBAC/pagination, manager reassignment & demotion sync, and mandatory rejection remarks',
  { skip: !EMULATOR_READY && 'Requires isolated Firebase Emulator (firebase.ci.json)' },
  async () => {
    const auth = getAdminAuth();
    const db = getAdminDb();

    const cid = 'CO_L5B_S2';
    const otherCid = 'CO_L5B_S2_OTHER';
    const ts = Date.now();

    const [adm, mgr1, mgr2, emp1, emp2, superAdm, otherAdm] = await Promise.all([
      createToken(auth, `adm_${ts}@l5b2.local`, { companyId: cid, employeeId: 'ADM_Q', role: 'admin' }),
      createToken(auth, `mgr1_${ts}@l5b2.local`, { companyId: cid, employeeId: 'MGR_Q1', role: 'manager' }),
      createToken(auth, `mgr2_${ts}@l5b2.local`, { companyId: cid, employeeId: 'MGR_Q2', role: 'manager' }),
      createToken(auth, `emp1_${ts}@l5b2.local`, { companyId: cid, employeeId: 'EMP_Q1', role: 'employee' }),
      createToken(auth, `emp2_${ts}@l5b2.local`, { companyId: cid, employeeId: 'EMP_Q2', role: 'employee' }),
      createToken(auth, `sa_${ts}@l5b2.local`, { role: 'super_admin', superAdminId: 'SA_Q', authVersion: 1 }),
      createToken(auth, `oadm_${ts}@l5b2.local`, { companyId: otherCid, employeeId: 'OADM_Q', role: 'admin' }),
    ]);

    await Promise.all([
      db.doc(`companies/${cid}`).set({ companyId: cid, companyName: 'Queue Co', status: 'Active' }),
      db.doc(`companies/${otherCid}`).set({ companyId: otherCid, companyName: 'Other Queue Co', status: 'Active' }),
      db.doc(`companies/${cid}/settings/attendance`).set({ timezone: 'Asia/Kolkata', weeklyOffDays: [0, 6], holidays: [] }),
      db.doc(`companies/${cid}/employees/ADM_Q`).set({ employeeId: 'ADM_Q', companyId: cid, fullName: 'Admin Q', email: `adm_${ts}@l5b2.local`, phone: '9000000001', designation: 'Admin', department: 'Admin', shift: 'General', geofenceEnabled: false, assignedGeofence: 'Exempted / Flexible', role: 'admin', status: 'Active', joiningDate: '2025-01-01', authUid: adm.uid }),
      db.doc(`companies/${cid}/employees/MGR_Q1`).set({ employeeId: 'MGR_Q1', companyId: cid, fullName: 'Manager Q1', email: `mgr1_${ts}@l5b2.local`, phone: '9000000002', designation: 'Lead', department: 'Eng', shift: 'General', geofenceEnabled: false, assignedGeofence: 'Exempted / Flexible', role: 'manager', status: 'Active', joiningDate: '2025-01-01', authUid: mgr1.uid }),
      db.doc(`companies/${cid}/employees/MGR_Q2`).set({ employeeId: 'MGR_Q2', companyId: cid, fullName: 'Manager Q2', email: `mgr2_${ts}@l5b2.local`, phone: '9000000003', designation: 'Lead', department: 'Ops', shift: 'General', geofenceEnabled: false, assignedGeofence: 'Exempted / Flexible', role: 'manager', status: 'Active', joiningDate: '2025-01-01', authUid: mgr2.uid }),
      db.doc(`companies/${cid}/employees/EMP_Q1`).set({ employeeId: 'EMP_Q1', companyId: cid, fullName: 'Emp Q1', email: `emp1_${ts}@l5b2.local`, phone: '9000000004', designation: 'Dev', department: 'Eng', shift: 'General', geofenceEnabled: false, assignedGeofence: 'Exempted / Flexible', role: 'employee', status: 'Active', joiningDate: '2025-01-01', managerEmployeeId: 'MGR_Q1', authUid: emp1.uid }),
      db.doc(`companies/${cid}/employees/EMP_Q2`).set({ employeeId: 'EMP_Q2', companyId: cid, fullName: 'Emp Q2', email: `emp2_${ts}@l5b2.local`, phone: '9000000005', designation: 'Dev', department: 'Ops', shift: 'General', geofenceEnabled: false, assignedGeofence: 'Exempted / Flexible', role: 'employee', status: 'Active', joiningDate: '2025-01-01', managerEmployeeId: 'MGR_Q2', authUid: emp2.uid }),
      db.doc(`companies/${otherCid}/employees/OADM_Q`).set({ employeeId: 'OADM_Q', companyId: otherCid, fullName: 'Other Admin', role: 'admin', status: 'Active', authUid: otherAdm.uid }),
      // Seed pending cancellation OLDER than 62 days (120+ days ago: 2026-08-10)
      db.doc(`companies/${cid}/leave_requests/LR_OLD_CANCEL_1`).set({
        id: 'LR_OLD_CANCEL_1', companyId: cid, employeeId: 'EMP_Q1', employeeName: 'Emp Q1',
        managerEmployeeId: 'MGR_Q1', category: 'Leave', leaveType: 'Casual Leave',
        fromDate: '2026-08-10', toDate: '2026-08-11', days: 2, status: 'Approved',
        cancellationStatus: 'Pending',
        cancellationRequest: { seq: 1, mode: 'full', requestedDates: ['2026-08-10', '2026-08-11'], requestedDays: 2, reason: 'Old leave cancellation', requestedBy: 'EMP_Q1', requestedAt: '2026-12-28T00:00:00Z', status: 'Pending' },
        appliedDate: '2026-08-01',
      }),
      // Seed a second pending cancellation for EMP_Q2 (assigned to MGR_Q2)
      db.doc(`companies/${cid}/leave_requests/LR_OLD_CANCEL_2`).set({
        id: 'LR_OLD_CANCEL_2', companyId: cid, employeeId: 'EMP_Q2', employeeName: 'Emp Q2',
        managerEmployeeId: 'MGR_Q2', category: 'Leave', leaveType: 'Sick Leave',
        fromDate: '2026-07-06', toDate: '2026-07-06', days: 1, status: 'Approved',
        cancellationStatus: 'Pending',
        cancellationRequest: { seq: 1, mode: 'full', requestedDates: ['2026-07-06'], requestedDays: 1, reason: 'Older than 62 days', requestedBy: 'EMP_Q2', requestedAt: '2026-12-28T00:00:00Z', status: 'Pending' },
        appliedDate: '2026-07-01',
      }),
      // Seed MGR_Q1's own pending cancellation (must be excluded from MGR_Q1's queue — self-approval guard)
      db.doc(`companies/${cid}/leave_requests/LR_MGR1_SELF_CANCEL`).set({
        id: 'LR_MGR1_SELF_CANCEL', companyId: cid, employeeId: 'MGR_Q1', employeeName: 'Manager Q1',
        managerEmployeeId: null, category: 'Leave', leaveType: 'Casual Leave',
        fromDate: '2026-08-14', toDate: '2026-08-14', days: 1, status: 'Approved',
        cancellationStatus: 'Pending',
        cancellationRequest: { seq: 1, mode: 'full', requestedDates: ['2026-08-14'], requestedDays: 1, reason: 'Manager self cancel', requestedBy: 'MGR_Q1', requestedAt: '2026-12-28T00:00:00Z', status: 'Pending' },
        appliedDate: '2026-08-01',
      }),
      // Seed open Pending leave for EMP_Q1 (for reassignment sync + mandatory rejection remarks)
      db.doc(`companies/${cid}/leave_requests/LR_PEND_Q1`).set({
        id: 'LR_PEND_Q1', companyId: cid, employeeId: 'EMP_Q1', employeeName: 'Emp Q1',
        managerEmployeeId: 'MGR_Q1', category: 'Leave', leaveType: 'Casual Leave',
        fromDate: '2027-01-12', toDate: '2027-01-12', days: 1, reason: 'Personal work',
        status: 'Pending', appliedDate: '2026-12-28',
      }),
      // Seed open Pending regularization for EMP_Q1 (for demotion sync + mandatory rejection remarks)
      db.doc(`companies/${cid}/regularization_requests/REG_PEND_Q1`).set({
        id: 'REG_PEND_Q1', companyId: cid, employeeId: 'EMP_Q1', employeeName: 'Emp Q1',
        managerEmployeeId: 'MGR_Q1', date: '2026-12-22', requestedCheckIn: '09:00 AM', requestedCheckOut: '06:00 PM',
        reason: 'Forgot punch', status: 'Pending', appliedDate: '2026-12-23',
      }),
      // Seed open Pending overtime & open Submitted claim for EMP_Q1 (M3/M4/L4 sync coverage)
      db.doc(`companies/${cid}/overtime_requests/OT_PEND_Q1`).set({
        id: 'OT_PEND_Q1', companyId: cid, employeeId: 'EMP_Q1', employeeName: 'Emp Q1',
        managerEmployeeId: 'MGR_Q1', date: '2026-12-21', requestedMinutes: 120,
        reason: 'Release support', status: 'Pending', createdAt: '2026-12-21T18:00:00Z',
      }),
      db.doc(`companies/${cid}/claims/CLM_OPEN_Q1`).set({
        id: 'CLM_OPEN_Q1', companyId: cid, employeeId: 'EMP_Q1', employeeName: 'Emp Q1',
        managerEmployeeId: 'MGR_Q1', managerName: 'Manager Q1 (Lead)',
        status: 'Submitted', amountPaise: 50000, title: 'Client travel',
      }),
      db.doc(`companies/${cid}/claims/CLM_CLOSED_Q1`).set({
        id: 'CLM_CLOSED_Q1', companyId: cid, employeeId: 'EMP_Q1', employeeName: 'Emp Q1',
        managerEmployeeId: 'MGR_Q1', managerName: 'Manager Q1 (Lead)',
        status: 'Settled', amountPaise: 25000, title: 'Old settled claim',
      }),
    ]);

    // =========================================================================
    // 1. Bounded Server-Side Pending Cancellation Queue (Option A, >62d, RBAC, Pagination)
    // =========================================================================
    assert.equal((await callHandler(approvalActionHandler, { method: 'GET', query: { op: 'leave-queues' } })).statusCode, 401);
    assert.equal((await callHandler(approvalActionHandler, { method: 'POST', token: adm.idToken, query: { op: 'leave-queues' } })).statusCode, 405);
    assert.equal((await callHandler(approvalActionHandler, { method: 'GET', token: emp1.idToken, query: { op: 'leave-queues' } })).statusCode, 403);
    assert.equal((await callHandler(approvalActionHandler, { method: 'GET', token: superAdm.idToken, query: { op: 'leave-queues' } })).statusCode, 403);
    assert.equal((await callHandler(approvalActionHandler, { method: 'GET', token: otherAdm.idToken, query: { op: 'leave-queues', companyId: cid } })).statusCode, 403);
    assert.equal((await callHandler(approvalActionHandler, { method: 'GET', token: adm.idToken, query: { op: 'leave-queues', limit: '51' } })).statusCode, 400);

    // Company Admin paginates all 3 non-self >62d pending cancellations (limit=2 -> 2 + 1)
    const admQ1 = await callHandler(approvalActionHandler, {
      method: 'GET', token: adm.idToken,
      query: { op: 'leave-queues', view: 'pending_cancellations', limit: '2' },
    });
    assert.equal(admQ1.statusCode, 200);
    assert.equal(admQ1.payload.items.length, 2);
    assert.equal(admQ1.payload.hasMore, true);
    assert.ok(admQ1.payload.nextCursor);

    const admQ2 = await callHandler(approvalActionHandler, {
      method: 'GET', token: adm.idToken,
      query: { op: 'leave-queues', view: 'pending_cancellations', limit: '2', cursor: admQ1.payload.nextCursor },
    });
    assert.equal(admQ2.statusCode, 200);
    assert.equal(admQ2.payload.items.length, 1);
    assert.equal(admQ2.payload.hasMore, false);
    const allAdmCancelIds = new Set([...admQ1.payload.items, ...admQ2.payload.items].map((i) => i.id));
    assert.equal(allAdmCancelIds.size, 3);
    assert.ok(allAdmCancelIds.has('LR_OLD_CANCEL_1'));
    assert.ok(allAdmCancelIds.has('LR_OLD_CANCEL_2'));
    assert.ok(allAdmCancelIds.has('LR_MGR1_SELF_CANCEL'));

    // MGR_Q1 sees ONLY assigned team's >62d pending cancellation (LR_OLD_CANCEL_1); excludes self & EMP_Q2
    const mgr1Q = await callHandler(approvalActionHandler, {
      method: 'GET', token: mgr1.idToken,
      query: { op: 'leave-queues', view: 'pending_cancellations', limit: '25' },
    });
    assert.equal(mgr1Q.statusCode, 200);
    assert.deepEqual(mgr1Q.payload.items.map((i) => i.id), ['LR_OLD_CANCEL_1']);

    // =========================================================================
    // 2. Manager Reassignment Synchronisation (Direct Edit + Manager Demotion)
    // =========================================================================
    // 2a. Direct reassignment: EMP_Q1 moved from MGR_Q1 -> MGR_Q2
    const reassignRes = await callHandler(employeesHandler, {
      method: 'POST', token: adm.idToken,
      body: { action: 'update', payload: { employeeId: 'EMP_Q1', managerEmployeeId: 'MGR_Q2' } },
    });
    assert.equal(reassignRes.statusCode, 200);

    // Both Pending leave, Pending cancellation, Pending reg, Pending OT, and Open Claim must now point to MGR_Q2
    assert.equal((await db.doc(`companies/${cid}/leave_requests/LR_PEND_Q1`).get()).data().managerEmployeeId, 'MGR_Q2');
    assert.equal((await db.doc(`companies/${cid}/leave_requests/LR_OLD_CANCEL_1`).get()).data().managerEmployeeId, 'MGR_Q2');
    assert.equal((await db.doc(`companies/${cid}/regularization_requests/REG_PEND_Q1`).get()).data().managerEmployeeId, 'MGR_Q2');
    assert.equal((await db.doc(`companies/${cid}/overtime_requests/OT_PEND_Q1`).get()).data().managerEmployeeId, 'MGR_Q2');
    const openClaimAfterDirect = (await db.doc(`companies/${cid}/claims/CLM_OPEN_Q1`).get()).data();
    assert.equal(openClaimAfterDirect.managerEmployeeId, 'MGR_Q2');
    assert.equal(openClaimAfterDirect.managerName, 'Manager Q2 (Lead)');
    // Settled claim must remain untouched
    assert.equal((await db.doc(`companies/${cid}/claims/CLM_CLOSED_Q1`).get()).data().managerEmployeeId, 'MGR_Q1');

    // L1: MGR_Q1 now has 0 subordinates -> queue short-circuits cleanly with empty items, hasMore=false, nextCursor=null
    const mgr1After = await callHandler(approvalActionHandler, {
      method: 'GET', token: mgr1.idToken,
      query: { op: 'leave-queues', view: 'pending_cancellations', limit: '1' },
    });
    assert.equal(mgr1After.statusCode, 200);
    assert.equal(mgr1After.payload.items.length, 0);
    assert.equal(mgr1After.payload.hasMore, false);
    assert.equal(mgr1After.payload.nextCursor, null);

    const mgr2After = await callHandler(approvalActionHandler, {
      method: 'GET', token: mgr2.idToken,
      query: { op: 'leave-queues', view: 'pending_cancellations' },
    });
    assert.deepEqual(mgr2After.payload.items.map((i) => i.id).sort(), ['LR_OLD_CANCEL_1', 'LR_OLD_CANCEL_2']);

    // 2b. M3: Subordinate bulk reassignment via Manager edit: assign EMP_Q1 back to MGR_Q1 via subordinateIds
    const bulkReassignRes = await callHandler(employeesHandler, {
      method: 'POST', token: adm.idToken,
      body: { action: 'update', payload: { employeeId: 'MGR_Q1', role: 'manager', subordinateIds: ['EMP_Q1'] } },
    });
    assert.equal(bulkReassignRes.statusCode, 200);
    assert.equal((await db.doc(`companies/${cid}/leave_requests/LR_PEND_Q1`).get()).data().managerEmployeeId, 'MGR_Q1');
    assert.equal((await db.doc(`companies/${cid}/leave_requests/LR_OLD_CANCEL_1`).get()).data().managerEmployeeId, 'MGR_Q1');
    assert.equal((await db.doc(`companies/${cid}/regularization_requests/REG_PEND_Q1`).get()).data().managerEmployeeId, 'MGR_Q1');
    assert.equal((await db.doc(`companies/${cid}/overtime_requests/OT_PEND_Q1`).get()).data().managerEmployeeId, 'MGR_Q1');
    const openClaimAfterBulk = (await db.doc(`companies/${cid}/claims/CLM_OPEN_Q1`).get()).data();
    assert.equal(openClaimAfterBulk.managerEmployeeId, 'MGR_Q1');
    assert.equal(openClaimAfterBulk.managerName, 'Manager Q1 (Lead)');

    // L3: Unrelated employee edit (phone only) succeeds cleanly without altering workflows
    const phoneEditRes = await callHandler(employeesHandler, {
      method: 'POST', token: adm.idToken,
      body: { action: 'update', payload: { employeeId: 'EMP_Q1', phone: '9999999999' } },
    });
    assert.equal(phoneEditRes.statusCode, 200);
    assert.equal((await db.doc(`companies/${cid}/employees/EMP_Q1`).get()).data().phone, '9999999999');
    assert.equal((await db.doc(`companies/${cid}/overtime_requests/OT_PEND_Q1`).get()).data().managerEmployeeId, 'MGR_Q1');

    // 2c. M4: Creating a new manager with subordinateIds syncs all open workflows + open claims
    const createMgrRes = await callHandler(employeesHandler, {
      method: 'POST', token: adm.idToken,
      body: {
        action: 'create',
        payload: {
          employeeId: 'MGR_Q3',
          fullName: 'Manager Q3',
          email: `mgr3_${ts}@l5b2.local`,
          phone: '9000000099',
          department: 'Eng',
          designation: 'Principal',
          joiningDate: '2025-01-01',
          role: 'manager',
          subordinateIds: ['EMP_Q1'],
        },
      },
    });
    assert.equal(createMgrRes.statusCode, 201);
    assert.equal((await db.doc(`companies/${cid}/employees/EMP_Q1`).get()).data().managerEmployeeId, 'MGR_Q3');
    assert.equal((await db.doc(`companies/${cid}/leave_requests/LR_PEND_Q1`).get()).data().managerEmployeeId, 'MGR_Q3');
    assert.equal((await db.doc(`companies/${cid}/leave_requests/LR_OLD_CANCEL_1`).get()).data().managerEmployeeId, 'MGR_Q3');
    assert.equal((await db.doc(`companies/${cid}/regularization_requests/REG_PEND_Q1`).get()).data().managerEmployeeId, 'MGR_Q3');
    assert.equal((await db.doc(`companies/${cid}/overtime_requests/OT_PEND_Q1`).get()).data().managerEmployeeId, 'MGR_Q3');
    const openClaimAfterCreate = (await db.doc(`companies/${cid}/claims/CLM_OPEN_Q1`).get()).data();
    assert.equal(openClaimAfterCreate.managerEmployeeId, 'MGR_Q3');
    assert.equal(openClaimAfterCreate.managerName, 'Manager Q3 (Principal)');

    // 2d. L4: Deactivating manager MGR_Q3 via set_status clears subordinates & workflows to Company Admin fallback
    const deactSetStatusRes = await callHandler(employeesHandler, {
      method: 'POST', token: adm.idToken,
      body: { action: 'set_status', payload: { employeeId: 'MGR_Q3', status: 'Inactive', relievingDate: '2026-12-29' } },
    });
    assert.equal(deactSetStatusRes.statusCode, 200);
    assert.equal((await db.doc(`companies/${cid}/employees/EMP_Q1`).get()).data().managerEmployeeId, null);
    assert.equal((await db.doc(`companies/${cid}/leave_requests/LR_PEND_Q1`).get()).data().managerEmployeeId, null);
    assert.equal((await db.doc(`companies/${cid}/overtime_requests/OT_PEND_Q1`).get()).data().managerEmployeeId, null);
    const openClaimAfterDeact = (await db.doc(`companies/${cid}/claims/CLM_OPEN_Q1`).get()).data();
    assert.equal(openClaimAfterDeact.managerEmployeeId, null);
    assert.equal(openClaimAfterDeact.managerName, 'Executive Management');

    // Move EMP_Q1 back to MGR_Q2, then demote MGR_Q2 -> Company Admin fallback
    const moveBackRes = await callHandler(employeesHandler, {
      method: 'POST', token: adm.idToken,
      body: { action: 'update', payload: { employeeId: 'EMP_Q1', managerEmployeeId: 'MGR_Q2' } },
    });
    assert.equal(moveBackRes.statusCode, 200);

    // 2e. M3: Manager demotion clears open leaves, cancellations, regularizations, overtime & claims
    const demoteRes = await callHandler(employeesHandler, {
      method: 'POST', token: adm.idToken,
      body: { action: 'update', payload: { employeeId: 'MGR_Q2', role: 'employee', reassignSubordinatesTo: '' } },
    });
    assert.equal(demoteRes.statusCode, 200);

    assert.equal((await db.doc(`companies/${cid}/leave_requests/LR_PEND_Q1`).get()).data().managerEmployeeId, null);
    assert.equal((await db.doc(`companies/${cid}/leave_requests/LR_OLD_CANCEL_1`).get()).data().managerEmployeeId, null);
    assert.equal((await db.doc(`companies/${cid}/leave_requests/LR_OLD_CANCEL_2`).get()).data().managerEmployeeId, null);
    assert.equal((await db.doc(`companies/${cid}/regularization_requests/REG_PEND_Q1`).get()).data().managerEmployeeId, null);
    assert.equal((await db.doc(`companies/${cid}/overtime_requests/OT_PEND_Q1`).get()).data().managerEmployeeId, null);
    const openClaimAfterDemote = (await db.doc(`companies/${cid}/claims/CLM_OPEN_Q1`).get()).data();
    assert.equal(openClaimAfterDemote.managerEmployeeId, null);
    assert.equal(openClaimAfterDemote.managerName, 'Executive Management');

    // Company Admin fallback still sees all pending cancellations & pending leaves
    const admFallbackLeaves = await callHandler(approvalActionHandler, {
      method: 'GET', token: adm.idToken,
      query: { op: 'leave-queues', view: 'pending_leaves' },
    });
    assert.equal(admFallbackLeaves.statusCode, 200);
    assert.deepEqual(admFallbackLeaves.payload.items.map((i) => i.id), ['LR_PEND_Q1']);

    // =========================================================================
    // 3. M1, M2 & L2: Mandatory Rejection Remarks Type Validation, Overtime & 400-Char Consistency
    // =========================================================================
    // Missing, empty, whitespace-only, 1-char, AND non-string remarks rejected with HTTP 400
    for (const badRemarks of [undefined, '', '   ', 'x', {}, 12, true, ['a', 'b']]) {
      const rLeave = await callHandler(approvalActionHandler, {
        method: 'POST', token: adm.idToken,
        body: { entity: 'leave', requestId: 'LR_PEND_Q1', decision: 'Rejected', ...(badRemarks !== undefined ? { remarks: badRemarks } : {}) },
      });
      assert.equal(rLeave.statusCode, 400);

      const rReg = await callHandler(approvalActionHandler, {
        method: 'POST', token: adm.idToken,
        body: { entity: 'regularization', requestId: 'REG_PEND_Q1', decision: 'Rejected', ...(badRemarks !== undefined ? { remarks: badRemarks } : {}) },
      });
      assert.equal(rReg.statusCode, 400);

      const rCancel = await callHandler(approvalActionHandler, {
        method: 'POST', token: adm.idToken,
        body: { action: 'review_leave_cancellation', requestId: 'LR_OLD_CANCEL_1', decision: 'Rejected', ...(badRemarks !== undefined ? { remarks: badRemarks } : {}) },
      });
      assert.equal(rCancel.statusCode, 400);

      const rOt = await callHandler(approvalActionHandler, {
        method: 'POST', token: adm.idToken,
        body: { action: 'review_overtime', requestId: 'OT_PEND_Q1', decision: 'Rejected', ...(badRemarks !== undefined ? { remarks: badRemarks } : {}) },
      });
      assert.equal(rOt.statusCode, 400);
    }

    // M2: Valid overtime rejection succeeds
    const validOtReject = await callHandler(approvalActionHandler, {
      method: 'POST', token: adm.idToken,
      body: { action: 'review_overtime', requestId: 'OT_PEND_Q1', decision: 'Rejected', remarks: '  Not pre-approved  ' },
    });
    assert.equal(validOtReject.statusCode, 200);
    assert.equal((await db.doc(`companies/${cid}/overtime_requests/OT_PEND_Q1`).get()).data().status, 'Rejected');

    // L2: Long (>400 char) rejection remarks trimmed & capped identically across adminRemarks and audit_logs
    const longRemarks = `  ${'R'.repeat(450)}  `;
    const expectedCapped = 'R'.repeat(400);
    const validReject = await callHandler(approvalActionHandler, {
      method: 'POST', token: adm.idToken,
      body: { entity: 'leave', requestId: 'LR_PEND_Q1', decision: 'Rejected', remarks: longRemarks },
    });
    assert.equal(validReject.statusCode, 200);
    const rejectedDoc = (await db.doc(`companies/${cid}/leave_requests/LR_PEND_Q1`).get()).data();
    assert.equal(rejectedDoc.status, 'Rejected');
    assert.equal(rejectedDoc.adminRemarks, expectedCapped);
    const auditSnap = await db.collection(`companies/${cid}/audit_logs`).where('targetId', '==', 'LR_PEND_Q1').get();
    const rejAudit = auditSnap.docs.map((d) => d.data()).find((a) => a.action === 'LEAVE_REJECTED');
    assert.ok(rejAudit);
    assert.equal(rejAudit.details.remarks, expectedCapped);
  }
);

// ============================================================================
// Stage 2 remediation hardening: 480-write guard, Auth-failure rollback,
// inactive manager via update, create-path guard, ID case differences,
// and strong rejection-remarks assertions.
// ============================================================================
test(
  'L5-B.3 Stage 2 Hardening Emulator: 480-write guard (no partial writes), Auth-failure rollback, inactive manager via update, create guard, case-insensitive IDs & strict remarks assertions',
  { skip: !EMULATOR_READY && 'Requires isolated Firebase Emulator (firebase.ci.json)' },
  async () => {
    const auth = getAdminAuth();
    const db = getAdminDb();
    const cid = 'CO_L5B_S2_GUARD';
    const ts = Date.now();
    const adm = await createToken(auth, `adm_g_${ts}@l5b2.local`, { companyId: cid, employeeId: 'ADM_G', role: 'admin' });

    const baseEmp = (id, role, extra = {}) => ({
      employeeId: id, companyId: cid, fullName: `Emp ${id}`, email: `${id.toLowerCase()}_${ts}@l5b2.local`,
      phone: '9000000000', designation: role === 'manager' ? 'Lead' : 'Dev', department: 'Eng', shift: 'General',
      geofenceEnabled: false, assignedGeofence: 'Exempted / Flexible', role, status: 'Active', joiningDate: '2025-01-01',
      ...extra,
    });
    const seedMany = async (docs) => {
      for (let i = 0; i < docs.length; i += 400) {
        const batch = db.batch();
        for (const [path, data] of docs.slice(i, i + 400)) batch.set(db.doc(path), data);
        await batch.commit();
      }
    };
    const leave = (id, empId, mgr) => ({
      id, companyId: cid, employeeId: empId, employeeName: empId, managerEmployeeId: mgr,
      category: 'Leave', leaveType: 'Casual Leave', fromDate: '2027-02-01', toDate: '2027-02-01', days: 1,
      status: 'Pending', appliedDate: '2026-12-28',
    });

    await db.doc(`companies/${cid}`).set({ companyId: cid, companyName: 'Guard Co', status: 'Active' });
    await seedMany([
      [`companies/${cid}/employees/ADM_G`, baseEmp('ADM_G', 'admin', { authUid: adm.uid })],
      // --- inactive-manager-via-update + case differences
      [`companies/${cid}/employees/MGR_A`, baseEmp('MGR_A', 'manager')],
      [`companies/${cid}/employees/EMP_A1`, baseEmp('EMP_A1', 'employee', { managerEmployeeId: 'MGR_A' })],
      [`companies/${cid}/employees/EMP_A2`, baseEmp('EMP_A2', 'employee')],
      // lower-case employeeId / managerEmployeeId on workflow docs (legacy casing)
      [`companies/${cid}/leave_requests/LR_CASE_A1`, leave('LR_CASE_A1', 'emp_a1', 'mgr_a')],
      [`companies/${cid}/claims/CLM_CASE_A1`, { id: 'CLM_CASE_A1', companyId: cid, employeeId: 'emp_a1', managerEmployeeId: 'mgr_a', managerName: 'Old Mgr', status: 'Draft' }],
      // --- 480 guard (update demotion)
      [`companies/${cid}/employees/MGR_B`, baseEmp('MGR_B', 'manager')],
      [`companies/${cid}/employees/EMP_B1`, baseEmp('EMP_B1', 'employee', { managerEmployeeId: 'MGR_B' })],
      // --- 480 guard (set_status deactivation)
      [`companies/${cid}/employees/MGR_C`, baseEmp('MGR_C', 'manager')],
      [`companies/${cid}/employees/EMP_C1`, baseEmp('EMP_C1', 'employee', { managerEmployeeId: 'MGR_C' })],
      // --- 480 guard (create path)
      [`companies/${cid}/employees/EMP_D1`, baseEmp('EMP_D1', 'employee', { managerEmployeeId: 'MGR_D' })],
      [`companies/${cid}/employees/MGR_D`, baseEmp('MGR_D', 'manager')],
      // --- Auth-failure rollback (update + set_status): non-existent Auth UIDs force Auth failure
      [`companies/${cid}/employees/MGR_E`, baseEmp('MGR_E', 'manager', { authUid: 'ghost-uid-update' })],
      [`companies/${cid}/employees/EMP_E1`, baseEmp('EMP_E1', 'employee', { managerEmployeeId: 'MGR_E', manager: 'Original Label' })],
      [`companies/${cid}/leave_requests/LR_E1`, leave('LR_E1', 'EMP_E1', 'MGR_E')],
      [`companies/${cid}/overtime_requests/OT_E1`, { id: 'OT_E1', companyId: cid, employeeId: 'EMP_E1', managerEmployeeId: 'MGR_E', status: 'Pending', requestedMinutes: 60 }],
      [`companies/${cid}/claims/CLM_E1`, { id: 'CLM_E1', companyId: cid, employeeId: 'EMP_E1', managerEmployeeId: 'MGR_E', managerName: 'Original Mgr Name', status: 'Submitted' }],
      [`companies/${cid}/employees/MGR_F`, baseEmp('MGR_F', 'manager', { authUid: 'ghost-uid-status' })],
      [`companies/${cid}/employees/EMP_F1`, baseEmp('EMP_F1', 'employee', { managerEmployeeId: 'MGR_F', manager: 'Original Label F' })],
      [`companies/${cid}/leave_requests/LR_F1`, leave('LR_F1', 'EMP_F1', 'MGR_F')],
      [`companies/${cid}/overtime_requests/OT_F1`, { id: 'OT_F1', companyId: cid, employeeId: 'EMP_F1', managerEmployeeId: 'MGR_F', status: 'Pending', requestedMinutes: 60 }],
      [`companies/${cid}/claims/CLM_F1`, { id: 'CLM_F1', companyId: cid, employeeId: 'EMP_F1', managerEmployeeId: 'MGR_F', managerName: 'Original Mgr F', status: 'Returned' }],
      // --- remarks assertions
      [`companies/${cid}/leave_requests/LR_RM`, leave('LR_RM', 'EMP_A2', null)],
      [`companies/${cid}/regularization_requests/REG_RM`, { id: 'REG_RM', companyId: cid, employeeId: 'EMP_A2', managerEmployeeId: null, date: '2026-12-22', requestedCheckIn: '09:00 AM', requestedCheckOut: '06:00 PM', reason: 'x', status: 'Pending' }],
      [`companies/${cid}/overtime_requests/OT_RM`, { id: 'OT_RM', companyId: cid, employeeId: 'EMP_A2', managerEmployeeId: null, status: 'Pending', requestedMinutes: 60 }],
      [`companies/${cid}/leave_requests/LR_CANCEL_RM`, {
        ...leave('LR_CANCEL_RM', 'EMP_A2', null), status: 'Approved', cancellationStatus: 'Pending',
        cancellationRequest: { seq: 1, mode: 'full', requestedDates: ['2027-02-01'], requestedDays: 1, reason: 'cancel', requestedBy: 'EMP_A2', requestedAt: '2026-12-28T00:00:00Z', status: 'Pending' },
      }],
    ]);

    const BIG = 500;
    await seedMany([
      ...Array.from({ length: BIG }, (_, i) => [`companies/${cid}/leave_requests/LR_BIG_B_${i}`, leave(`LR_BIG_B_${i}`, 'EMP_B1', 'MGR_B')]),
      ...Array.from({ length: BIG }, (_, i) => [`companies/${cid}/leave_requests/LR_BIG_C_${i}`, leave(`LR_BIG_C_${i}`, 'EMP_C1', 'MGR_C')]),
      ...Array.from({ length: BIG }, (_, i) => [`companies/${cid}/leave_requests/LR_BIG_D_${i}`, leave(`LR_BIG_D_${i}`, 'EMP_D1', 'MGR_D')]),
    ]);
    const countMgr = async (prefix, mgr) => {
      const snap = await db.collection(`companies/${cid}/leave_requests`).where('managerEmployeeId', '==', mgr).get();
      return snap.docs.filter((d) => d.id.startsWith(prefix)).length;
    };

    // ---- 1. Inactive manager via UPDATE path: ignores subordinateIds, reassigns ALL subordinates to Company Admin fallback
    //         + case-insensitive workflow matching (legacy lower-case IDs)
    const inactiveRes = await callHandler(employeesHandler, {
      method: 'POST', token: adm.idToken,
      body: { action: 'update', payload: { employeeId: 'MGR_A', role: 'manager', status: 'Inactive', relievingDate: '2026-12-29', subordinateIds: ['EMP_A2'] } },
    });
    assert.equal(inactiveRes.statusCode, 200, JSON.stringify(inactiveRes.payload));
    const subA1 = (await db.doc(`companies/${cid}/employees/EMP_A1`).get()).data();
    assert.equal(subA1.managerEmployeeId, null);
    assert.equal(subA1.manager, 'Executive Management');
    // subordinateIds ignored: EMP_A2 NOT assigned to the deactivated manager
    assert.notEqual((await db.doc(`companies/${cid}/employees/EMP_A2`).get()).data().managerEmployeeId, 'MGR_A');
    // Case differences: lower-case employeeId workflow docs still synced
    assert.equal((await db.doc(`companies/${cid}/leave_requests/LR_CASE_A1`).get()).data().managerEmployeeId, null);
    const caseClaim = (await db.doc(`companies/${cid}/claims/CLM_CASE_A1`).get()).data();
    assert.equal(caseClaim.managerEmployeeId, null);
    assert.equal(caseClaim.managerName, 'Executive Management');

    // ---- 2. 480-write guard on UPDATE demotion: 409, NO partial writes
    const guardUpdate = await callHandler(employeesHandler, {
      method: 'POST', token: adm.idToken,
      body: { action: 'update', payload: { employeeId: 'MGR_B', role: 'employee', reassignSubordinatesTo: '' } },
    });
    assert.equal(guardUpdate.statusCode, 409);
    assert.match(String(guardUpdate.payload?.error || ''), /exceeding the safe single-transaction limit/i);
    assert.equal((await db.doc(`companies/${cid}/employees/MGR_B`).get()).data().role, 'manager');
    assert.equal((await db.doc(`companies/${cid}/employees/EMP_B1`).get()).data().managerEmployeeId, 'MGR_B');
    assert.equal(await countMgr('LR_BIG_B_', 'MGR_B'), BIG);

    // ---- 3. 480-write guard on set_status deactivation: 409, NO partial writes
    const guardStatus = await callHandler(employeesHandler, {
      method: 'POST', token: adm.idToken,
      body: { action: 'set_status', payload: { employeeId: 'MGR_C', status: 'Inactive', relievingDate: '2026-12-29' } },
    });
    assert.equal(guardStatus.statusCode, 409);
    assert.match(String(guardStatus.payload?.error || ''), /exceeding the safe single-transaction limit/i);
    assert.equal((await db.doc(`companies/${cid}/employees/MGR_C`).get()).data().status, 'Active');
    assert.equal((await db.doc(`companies/${cid}/employees/EMP_C1`).get()).data().managerEmployeeId, 'MGR_C');
    assert.equal(await countMgr('LR_BIG_C_', 'MGR_C'), BIG);

    // ---- 4. 480-write guard on CREATE with subordinateIds: 409, no employee created, no partial writes
    const guardCreate = await callHandler(employeesHandler, {
      method: 'POST', token: adm.idToken,
      body: {
        action: 'create',
        payload: {
          employeeId: 'MGR_NEWG', fullName: 'Manager New G', email: `mgrnewg_${ts}@l5b2.local`, phone: '9000000077',
          department: 'Eng', designation: 'Principal', joiningDate: '2025-01-01', role: 'manager', subordinateIds: ['EMP_D1'],
        },
      },
    });
    assert.equal(guardCreate.statusCode, 409);
    assert.match(String(guardCreate.payload?.error || ''), /exceeding the safe single-transaction limit/i);
    assert.equal((await db.doc(`companies/${cid}/employees/MGR_NEWG`).get()).exists, false);
    assert.equal((await db.doc(`companies/${cid}/employees/EMP_D1`).get()).data().managerEmployeeId, 'MGR_D');
    assert.equal(await countMgr('LR_BIG_D_', 'MGR_D'), BIG);

    // ---- 5. Auth-failure rollback on UPDATE (role change -> Auth failure -> full compensating rollback)
    const authFailUpdate = await callHandler(employeesHandler, {
      method: 'POST', token: adm.idToken,
      body: { action: 'update', payload: { employeeId: 'MGR_E', role: 'employee', reassignSubordinatesTo: '' } },
    });
    assert.equal(authFailUpdate.statusCode, 500);
    assert.equal((await db.doc(`companies/${cid}/employees/MGR_E`).get()).data().role, 'manager');
    const subE1 = (await db.doc(`companies/${cid}/employees/EMP_E1`).get()).data();
    assert.equal(subE1.managerEmployeeId, 'MGR_E');
    assert.equal(subE1.manager, 'Original Label');
    assert.equal((await db.doc(`companies/${cid}/leave_requests/LR_E1`).get()).data().managerEmployeeId, 'MGR_E');
    assert.equal((await db.doc(`companies/${cid}/overtime_requests/OT_E1`).get()).data().managerEmployeeId, 'MGR_E');
    const clmE1 = (await db.doc(`companies/${cid}/claims/CLM_E1`).get()).data();
    assert.equal(clmE1.managerEmployeeId, 'MGR_E');
    assert.equal(clmE1.managerName, 'Original Mgr Name');

    // ---- 6. Auth-failure rollback on SET_STATUS deactivation
    const authFailStatus = await callHandler(employeesHandler, {
      method: 'POST', token: adm.idToken,
      body: { action: 'set_status', payload: { employeeId: 'MGR_F', status: 'Inactive', relievingDate: '2026-12-29' } },
    });
    assert.equal(authFailStatus.statusCode, 500);
    assert.match(String(authFailStatus.payload?.error || ''), /rolled back safely/i);
    assert.equal((await db.doc(`companies/${cid}/employees/MGR_F`).get()).data().status, 'Active');
    const subF1 = (await db.doc(`companies/${cid}/employees/EMP_F1`).get()).data();
    assert.equal(subF1.managerEmployeeId, 'MGR_F');
    assert.equal(subF1.manager, 'Original Label F');
    assert.equal((await db.doc(`companies/${cid}/leave_requests/LR_F1`).get()).data().managerEmployeeId, 'MGR_F');
    assert.equal((await db.doc(`companies/${cid}/overtime_requests/OT_F1`).get()).data().managerEmployeeId, 'MGR_F');
    const clmF1 = (await db.doc(`companies/${cid}/claims/CLM_F1`).get()).data();
    assert.equal(clmF1.managerEmployeeId, 'MGR_F');
    assert.equal(clmF1.managerName, 'Original Mgr F');

    // ---- 7. Strong rejection-remarks assertions (correct status AND correct reason, all four rejection routes)
    const routes = [
      { name: 'leave', body: { entity: 'leave', requestId: 'LR_RM' } },
      { name: 'regularization', body: { entity: 'regularization', requestId: 'REG_RM' } },
      { name: 'cancellation', body: { action: 'review_leave_cancellation', requestId: 'LR_CANCEL_RM' } },
      { name: 'overtime', body: { action: 'review_overtime', requestId: 'OT_RM' } },
    ];
    for (const r of routes) {
      for (const bad of [{}, 12, true, ['a', 'b']]) {
        const out = await callHandler(approvalActionHandler, { method: 'POST', token: adm.idToken, body: { ...r.body, decision: 'Rejected', remarks: bad } });
        assert.equal(out.statusCode, 400, `${r.name} non-string ${JSON.stringify(bad)}`);
        assert.match(String(out.payload?.error || ''), /Remarks must be a string/i, `${r.name} non-string reason`);
      }
      for (const short of [undefined, '', '   ', 'x']) {
        const out = await callHandler(approvalActionHandler, {
          method: 'POST', token: adm.idToken,
          body: { ...r.body, decision: 'Rejected', ...(short !== undefined ? { remarks: short } : {}) },
        });
        assert.equal(out.statusCode, 400, `${r.name} short ${JSON.stringify(short)}`);
        assert.match(String(out.payload?.error || ''), /remarks.*(mandatory|required).*2 characters|minimum 2 characters/i, `${r.name} short reason`);
      }
    }
    // Nothing was mutated by any rejected attempt
    assert.equal((await db.doc(`companies/${cid}/leave_requests/LR_RM`).get()).data().status, 'Pending');
    assert.equal((await db.doc(`companies/${cid}/regularization_requests/REG_RM`).get()).data().status, 'Pending');
    assert.equal((await db.doc(`companies/${cid}/overtime_requests/OT_RM`).get()).data().status, 'Pending');
    assert.equal((await db.doc(`companies/${cid}/leave_requests/LR_CANCEL_RM`).get()).data().cancellationStatus, 'Pending');
  }
);

test(
  'L5-B.3 Stage 2 Remarks Persistence Emulator: valid remarks accepted on all routes; identical trimmed+capped text in adminRemarks, leave_ledger and audit_logs',
  { skip: !EMULATOR_READY && 'Requires isolated Firebase Emulator (firebase.ci.json)' },
  async () => {
    const auth = getAdminAuth();
    const db = getAdminDb();
    const cid = 'CO_L5B_S2_REMARKS';
    const ts = Date.now();
    const adm = await createToken(auth, `adm_r_${ts}@l5b2.local`, { companyId: cid, employeeId: 'ADM_R', role: 'admin' });
    const emp = (id, role, extra = {}) => ({
      employeeId: id, companyId: cid, fullName: `Emp ${id}`, email: `${id.toLowerCase()}_${ts}@l5b2.local`,
      phone: '9000000000', designation: 'Dev', department: 'Eng', shift: 'General', geofenceEnabled: false,
      assignedGeofence: 'Exempted / Flexible', role, status: 'Active', joiningDate: '2025-01-01', ...extra,
    });
    await Promise.all([
      db.doc(`companies/${cid}`).set({ companyId: cid, companyName: 'Remarks Co', status: 'Active' }),
      db.doc(`companies/${cid}/employees/ADM_R`).set(emp('ADM_R', 'admin', { authUid: adm.uid })),
      db.doc(`companies/${cid}/employees/EMP_R1`).set(emp('EMP_R1', 'employee')),
      db.doc(`companies/${cid}/leave_requests/LR_R1`).set({
        id: 'LR_R1', companyId: cid, employeeId: 'EMP_R1', employeeName: 'EMP_R1', managerEmployeeId: null,
        category: 'Leave', leaveType: 'Casual Leave', categoryCode: 'CL', policyVersionId: 'PV_R1', leaveYearKey: '2027',
        isPaid: true, fromDate: '2027-02-01', toDate: '2027-02-01', days: 1, status: 'Pending', appliedDate: '2026-12-28',
      }),
      db.doc(`companies/${cid}/regularization_requests/REG_R1`).set({
        id: 'REG_R1', companyId: cid, employeeId: 'EMP_R1', managerEmployeeId: null, date: '2026-12-22',
        requestedCheckIn: '09:00 AM', requestedCheckOut: '06:00 PM', reason: 'Forgot', status: 'Pending',
      }),
      db.doc(`companies/${cid}/overtime_requests/OT_R1`).set({
        id: 'OT_R1', companyId: cid, employeeId: 'EMP_R1', managerEmployeeId: null, status: 'Pending', requestedMinutes: 60,
      }),
    ]);

    const raw = `   ${'Z'.repeat(450)}   `;
    const expected = 'Z'.repeat(400);

    // Leave rejection: identical text in adminRemarks, leave_ledger (LREJ_) and audit_logs
    const leaveRes = await callHandler(approvalActionHandler, {
      method: 'POST', token: adm.idToken, body: { entity: 'leave', requestId: 'LR_R1', decision: 'Rejected', remarks: raw },
    });
    assert.equal(leaveRes.statusCode, 200, JSON.stringify(leaveRes.payload));
    const leaveDoc = (await db.doc(`companies/${cid}/leave_requests/LR_R1`).get()).data();
    assert.equal(leaveDoc.status, 'Rejected');
    assert.equal(leaveDoc.adminRemarks, expected);
    const ledgerSnap = await db.collection(`companies/${cid}/leave_ledger`).get();
    const ledgerEntry = ledgerSnap.docs.map((d) => d.data()).find((e) => e.referenceId === 'LR_R1' && e.txType === 'LEAVE_REVERSAL');
    assert.ok(ledgerEntry, 'LREJ ledger entry must exist');
    assert.equal(ledgerEntry.reason, expected);
    const auditSnap = await db.collection(`companies/${cid}/audit_logs`).where('targetId', '==', 'LR_R1').get();
    const audit = auditSnap.docs.map((d) => d.data()).find((a) => a.action === 'LEAVE_REJECTED');
    assert.ok(audit);
    assert.equal(audit.details.remarks, expected);

    // Regularization rejection with valid trimmed remarks
    const regRes = await callHandler(approvalActionHandler, {
      method: 'POST', token: adm.idToken, body: { entity: 'regularization', requestId: 'REG_R1', decision: 'Rejected', remarks: '  Not valid  ' },
    });
    assert.equal(regRes.statusCode, 200, JSON.stringify(regRes.payload));
    const regDoc = (await db.doc(`companies/${cid}/regularization_requests/REG_R1`).get()).data();
    assert.equal(regDoc.status, 'Rejected');
    assert.equal(regDoc.adminRemarks, 'Not valid');

    // Overtime rejection with valid trimmed remarks accepted
    const otRes = await callHandler(approvalActionHandler, {
      method: 'POST', token: adm.idToken, body: { action: 'review_overtime', requestId: 'OT_R1', decision: 'Rejected', remarks: '  Over budget  ' },
    });
    assert.equal(otRes.statusCode, 200, JSON.stringify(otRes.payload));
    assert.equal((await db.doc(`companies/${cid}/overtime_requests/OT_R1`).get()).data().status, 'Rejected');
  }
);
