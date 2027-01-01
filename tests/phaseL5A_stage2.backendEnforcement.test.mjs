import test from 'node:test';
import assert from 'node:assert/strict';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const approvalActionHandler = jiti('../api/approvals/action.ts').default;
const { getAdminAuth, getAdminDb, getCompanyNowParts } = jiti('../api/_lib/firebaseAdmin.ts');
const { normalizeLeaveCategoryPolicyConfig } = jiti('../src/utils/leavePolicyEngine.ts');

const EMULATOR_READY =
  Boolean(process.env.FIRESTORE_EMULATOR_HOST) && Boolean(process.env.FIREBASE_AUTH_EMULATOR_HOST);

function addDaysIso(isoDate, deltaDays) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function nextWeekdayIso(startIso, targetDow) {
  let cur = startIso;
  for (let i = 0; i < 14; i++) {
    const [y, m, d] = cur.split('-').map(Number);
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    if (dow === targetDow) return cur;
    cur = addDaysIso(cur, 1);
  }
  return cur;
}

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

async function callAction(idToken, body) {
  let statusCode = 200;
  let payload = null;
  const req = {
    method: 'POST',
    headers: { authorization: `Bearer ${idToken}` },
    query: {},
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
  await approvalActionHandler(req, res);
  return { statusCode, payload };
}

test(
  'L5-A.2 Stage 2 Emulator: Server-authoritative metadata, all 4 unpaid paths, policy flags, mandatory Pending, sandwich approvedDates, and RBAC',
  { skip: !EMULATOR_READY && 'Requires isolated Firebase Emulator (firebase.ci.json)' },
  async () => {
    const auth = getAdminAuth();
    const db = getAdminDb();

    const cid = 'CO_L5A2_S2';
    const otherCid = 'CO_L5A2_OTHER';
    const ts = Date.now();

    const [emp, mgr, otherMgr, admin, otherAdmin] = await Promise.all([
      createToken(auth, `emp_${ts}@l5a2.local`, { companyId: cid, employeeId: 'EMP_S2', role: 'employee' }),
      createToken(auth, `mgr_${ts}@l5a2.local`, { companyId: cid, employeeId: 'MGR_S2', role: 'manager' }),
      createToken(auth, `omgr_${ts}@l5a2.local`, { companyId: cid, employeeId: 'OMGR_S2', role: 'manager' }),
      createToken(auth, `adm_${ts}@l5a2.local`, { companyId: cid, employeeId: 'ADM_S2', role: 'admin' }),
      createToken(auth, `oadm_${ts}@l5a2.local`, { companyId: otherCid, employeeId: 'OADM_S2', role: 'admin' }),
    ]);

    const nyToday = getCompanyNowParts('America/New_York').dateStr;
    const yesterday = addDaysIso(nyToday, -1);
    const futureMon = nextWeekdayIso(addDaysIso(nyToday, 7), 1);
    const futureTue = addDaysIso(futureMon, 1);
    const futureWed = addDaysIso(futureMon, 2);
    const futureThu = addDaysIso(futureMon, 3);
    const futureFri = addDaysIso(futureMon, 4);
    const futureSat = addDaysIso(futureMon, 5);
    const futureSun = addDaysIso(futureMon, 6);
    const futureNextMon = addDaysIso(futureMon, 7);
    const futureNextTue = addDaysIso(futureMon, 8);
    const futureNextWed = addDaysIso(futureMon, 9);

    const policy = {
      companyId: cid,
      activeVersionId: 'v_s2_1',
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
          code: 'CL',
          name: 'Casual Leave',
          isPaid: true,
          annualEntitlement: 20,
          allowHalfDay: true,
          allowBackdated: true,
          requiresApproval: true,
        }),
        normalizeLeaveCategoryPolicyConfig({
          code: 'REST',
          name: 'Restricted Leave',
          isPaid: true,
          annualEntitlement: 10,
          allowHalfDay: false,
          allowBackdated: false,
          // Simulate a legacy policy doc with requiresApproval: false — backend must STILL force Pending!
          requiresApproval: false,
        }),
        normalizeLeaveCategoryPolicyConfig({
          code: 'SAB',
          name: 'Sabbatical',
          isPaid: false,
          annualEntitlement: 0,
          allowHalfDay: true,
          allowBackdated: true,
          requiresApproval: true,
        }),
        normalizeLeaveCategoryPolicyConfig({
          code: 'LOP',
          name: 'Unpaid Leave (LOP)',
          isPaid: false,
          annualEntitlement: 0,
          allowHalfDay: false,
          allowBackdated: false,
          requiresApproval: true,
        }),
      ],
    };

    await Promise.all([
      db.doc(`companies/${cid}`).set({ companyId: cid, companyName: 'Stage 2 Co', status: 'Active' }),
      db.doc(`companies/${otherCid}`).set({ companyId: otherCid, companyName: 'Other Co', status: 'Active' }),
      db.doc(`companies/${cid}/settings/attendance`).set({
        timezone: 'America/New_York',
        weeklyOffDays: [0, 6],
        holidays: [],
      }),
      db.doc(`companies/${cid}/settings/leave_policy`).set(policy),
      db.doc(`companies/${cid}/settings/leave_policy/versions/v_s2_1`).set({
        versionId: 'v_s2_1',
        companyId: cid,
        effectiveFrom: '2026-01-01',
        policy,
        createdAt: '2026-01-01T00:00:00Z',
        createdBy: 'seed',
      }),
      db.doc(`companies/${cid}/employees/EMP_S2`).set({
        employeeId: 'EMP_S2',
        companyId: cid,
        fullName: 'Stage 2 Employee',
        role: 'employee',
        status: 'Active',
        joiningDate: '2025-01-01',
        managerEmployeeId: 'MGR_S2',
        authUid: emp.uid,
      }),
      db.doc(`companies/${cid}/employees/MGR_S2`).set({
        employeeId: 'MGR_S2',
        companyId: cid,
        fullName: 'Stage 2 Manager',
        role: 'manager',
        status: 'Active',
        joiningDate: '2025-01-01',
        authUid: mgr.uid,
      }),
      db.doc(`companies/${cid}/employees/OMGR_S2`).set({
        employeeId: 'OMGR_S2',
        companyId: cid,
        fullName: 'Other Manager',
        role: 'manager',
        status: 'Active',
        joiningDate: '2025-01-01',
        authUid: otherMgr.uid,
      }),
      db.doc(`companies/${cid}/employees/ADM_S2`).set({
        employeeId: 'ADM_S2',
        companyId: cid,
        fullName: 'Stage 2 Admin',
        role: 'admin',
        status: 'Active',
        authUid: admin.uid,
      }),
      db.doc(`companies/${otherCid}/employees/OADM_S2`).set({
        employeeId: 'OADM_S2',
        companyId: otherCid,
        fullName: 'Other Admin',
        role: 'admin',
        status: 'Active',
        authUid: otherAdmin.uid,
      }),
      db.doc(`companies/${cid}/leave_balances/EMP_S2`).set({
        companyId: cid,
        employeeId: 'EMP_S2',
        casualLeave: { available: 20, total: 20, used: 0 },
        sickLeave: { available: 10, total: 10, used: 0 },
        earnedLeave: { available: 10, total: 10, used: 0 },
        permissionsRemaining: 2,
        permissionsTotal: 2,
        unpaidLeaveUsed: 0,
        categories: {
          CL: {
            categoryCode: 'CL',
            categoryName: 'Casual Leave',
            annualEntitlement: 20,
            creditedTotal: 20,
            available: 20,
            used: 0,
            pendingReserved: 0,
          },
          REST: {
            categoryCode: 'REST',
            categoryName: 'Restricted Leave',
            annualEntitlement: 10,
            creditedTotal: 10,
            available: 10,
            used: 0,
            pendingReserved: 0,
          },
        },
      }),
      db.doc(`companies/${cid}/leave_ledger/SEED_CL`).set({
        id: 'SEED_CL',
        companyId: cid,
        employeeId: 'EMP_S2',
        categoryCode: 'CL',
        leaveYearKey: futureMon.slice(0, 4),
        periodKey: futureMon.slice(0, 7),
        txType: 'OPENING_BALANCE',
        daysDelta: 20,
        reservedDelta: 0,
        policyVersionId: 'v_s2_1',
        createdAt: '2026-01-01T00:00:00Z',
        actorId: 'seed',
      }),
      db.doc(`companies/${cid}/leave_ledger/SEED_REST`).set({
        id: 'SEED_REST',
        companyId: cid,
        employeeId: 'EMP_S2',
        categoryCode: 'REST',
        leaveYearKey: futureMon.slice(0, 4),
        periodKey: futureMon.slice(0, 7),
        txType: 'OPENING_BALANCE',
        daysDelta: 10,
        reservedDelta: 0,
        policyVersionId: 'v_s2_1',
        createdAt: '2026-01-01T00:00:00Z',
        actorId: 'seed',
      }),
    ]);

    // 1. Policy restrictions: allowHalfDay === false rejected (400) — both explicit days: 0.5 and leaveType: "Half Day Leave"
    const halfBlocked = await callAction(emp.idToken, {
      action: 'submit_leave',
      leaveType: 'Restricted Leave',
      categoryCode: 'REST',
      fromDate: futureMon,
      toDate: futureMon,
      days: 0.5,
      reason: 'Trying half-day on restricted category',
    });
    assert.equal(halfBlocked.statusCode, 400);
    assert.match(String(halfBlocked.payload?.error || ''), /Half-day leave is not permitted/i);

    const halfByTypeBlocked = await callAction(emp.idToken, {
      action: 'submit_leave',
      leaveType: 'Half Day Leave',
      categoryCode: 'REST',
      fromDate: futureMon,
      toDate: futureMon,
      reason: 'Trying Half Day Leave string without days: 0.5 on restricted category',
    });
    assert.equal(halfByTypeBlocked.statusCode, 400);
    assert.match(String(halfByTypeBlocked.payload?.error || ''), /Half-day leave is not permitted/i);

    // 1b. Policy restrictions also enforced on policy categories whose names contain "unpaid" / "lop"
    const lopHalfBlocked = await callAction(emp.idToken, {
      action: 'submit_leave',
      leaveType: 'Unpaid Leave (LOP)',
      categoryCode: 'LOP',
      fromDate: futureMon,
      toDate: futureMon,
      days: 0.5,
      reason: 'Trying half-day on restricted LOP policy category',
    });
    assert.equal(lopHalfBlocked.statusCode, 400);
    assert.match(String(lopHalfBlocked.payload?.error || ''), /Half-day leave is not permitted/i);

    const lopBackdateBlocked = await callAction(emp.idToken, {
      action: 'submit_leave',
      leaveType: 'Unpaid Leave (LOP)',
      categoryCode: 'LOP',
      fromDate: yesterday,
      toDate: yesterday,
      days: 1,
      reason: 'Trying backdated LOP on restricted LOP policy category',
    });
    assert.equal(lopBackdateBlocked.statusCode, 400);
    assert.match(String(lopBackdateBlocked.payload?.error || ''), /Backdated leave requests are not permitted/i);

    // Valid future full-day LOP still succeeds with unpaid accounting (isPaid: false, 0 ledger entries)
    const lopValidDate = nextWeekdayIso(addDaysIso(futureNextWed, 10), 2); // Tuesday (working day)
    const lopValid = await callAction(emp.idToken, {
      action: 'submit_leave',
      leaveType: 'Unpaid Leave (LOP)',
      categoryCode: 'LOP',
      fromDate: lopValidDate,
      toDate: lopValidDate,
      days: 1,
      reason: 'Valid future full-day LOP',
    });
    assert.equal(lopValid.statusCode, 200);
    assert.equal(lopValid.payload.request.isPaid, false);
    assert.equal((await db.doc(`companies/${cid}/leave_ledger/LRES_${lopValid.payload.request.id}`).get()).exists, false);

    // 2. Policy restrictions: allowBackdated === false rejected (400) using tenant timezone
    const backdateBlocked = await callAction(emp.idToken, {
      action: 'submit_leave',
      leaveType: 'Restricted Leave',
      categoryCode: 'REST',
      fromDate: yesterday,
      toDate: yesterday,
      days: 1,
      reason: 'Trying backdated leave on restricted category',
    });
    assert.equal(backdateBlocked.statusCode, 400);
    assert.match(String(backdateBlocked.payload?.error || ''), /Backdated leave requests are not permitted/i);

    // 3. Legacy requiresApproval: false NEVER auto-approves — MUST remain Pending
    const noAutoApprove = await callAction(emp.idToken, {
      action: 'submit_leave',
      leaveType: 'Restricted Leave',
      categoryCode: 'REST',
      fromDate: futureMon,
      toDate: futureMon,
      days: 1,
      reason: 'Verify mandatory Pending status',
    });
    assert.equal(noAutoApprove.statusCode, 200);
    assert.equal(noAutoApprove.payload.request.status, 'Pending');
    assert.equal(noAutoApprove.payload.request.isPaid, true);
    assert.deepEqual(noAutoApprove.payload.request.approvedDates, [futureMon]);

    // 4. All 4 unpaid reservation/release paths + tamper resistance
    // 4a. Submit custom unpaid SAB with tampered client isPaid: true -> server forces isPaid: false, 0 ledger entries
    const sabSubmit1 = await callAction(emp.idToken, {
      action: 'submit_leave',
      leaveType: 'Sabbatical',
      categoryCode: 'SAB',
      isPaid: true, // client tamper attempt
      policyVersionId: 'TAMPERED_VER',
      leaveYearKey: '1999',
      fromDate: futureTue,
      toDate: futureTue,
      days: 1,
      reason: 'Sabbatical test 1 (will cancel pending)',
    });
    assert.equal(sabSubmit1.statusCode, 200);
    const sabId1 = sabSubmit1.payload.request.id;
    assert.equal(sabSubmit1.payload.request.isPaid, false);
    assert.equal(sabSubmit1.payload.request.categoryCode, 'SAB');
    assert.equal(sabSubmit1.payload.request.policyVersionId, 'v_s2_1');
    assert.notEqual(sabSubmit1.payload.request.leaveYearKey, '1999');
    assert.equal(sabSubmit1.payload.request.leaveYearKey, `CY${futureTue.slice(0, 4)}`);
    assert.equal(sabSubmit1.payload.request.status, 'Pending');
    assert.deepEqual(sabSubmit1.payload.request.approvedDates, [futureTue]);
    assert.equal((await db.doc(`companies/${cid}/leave_ledger/LRES_${sabId1}`).get()).exists, false);

    // 4b. Pending cancel of unpaid SAB -> 0 LCAN_ ledger entry
    const sabCancelPending = await callAction(emp.idToken, {
      action: 'cancel_leave',
      requestId: sabId1,
    });
    assert.equal(sabCancelPending.statusCode, 200);
    assert.equal((await db.doc(`companies/${cid}/leave_ledger/LCAN_${sabId1}`).get()).exists, false);

    // 4c. Submit + Reject custom unpaid SAB -> 0 LREJ_ ledger entry
    const sabSubmit2 = await callAction(emp.idToken, {
      action: 'submit_leave',
      leaveType: 'Sabbatical',
      categoryCode: 'SAB',
      fromDate: futureWed,
      toDate: futureWed,
      days: 1,
      reason: 'Sabbatical test 2 (will reject)',
    });
    assert.equal(sabSubmit2.statusCode, 200);
    const sabId2 = sabSubmit2.payload.request.id;

    // RBAC checks on sabId2: unassigned manager (403), cross-tenant admin (403), self-approval (403)
    const unauthMgr = await callAction(otherMgr.idToken, { entity: 'leave', requestId: sabId2, decision: 'Approved' });
    assert.equal(unauthMgr.statusCode, 403);
    const crossTenantNoHint = await callAction(otherAdmin.idToken, { entity: 'leave', requestId: sabId2, decision: 'Approved' });
    assert.equal(crossTenantNoHint.statusCode, 404);
    const crossTenantTampered = await callAction(otherAdmin.idToken, {
      companyId: cid,
      entity: 'leave',
      requestId: sabId2,
      decision: 'Approved',
    });
    // L5-D.2 Stage 1: Main approval branch explicitly rejects mismatched body.companyId with HTTP 403
    assert.equal(crossTenantTampered.statusCode, 403);

    // Self-approval block (manager cannot approve own leave -> 403)
    const mgrOwnLeave = await callAction(mgr.idToken, {
      action: 'submit_leave',
      leaveType: 'Sabbatical',
      categoryCode: 'SAB',
      fromDate: futureWed,
      toDate: futureWed,
      days: 1,
      reason: 'Manager own leave for self-approval test',
    });
    assert.equal(mgrOwnLeave.statusCode, 200);
    const selfApprove = await callAction(mgr.idToken, {
      entity: 'leave',
      requestId: mgrOwnLeave.payload.request.id,
      decision: 'Approved',
    });
    assert.equal(selfApprove.statusCode, 403);

    const sabReject = await callAction(mgr.idToken, {
      entity: 'leave',
      requestId: sabId2,
      decision: 'Rejected',
      remarks: 'Not feasible this week',
    });
    assert.equal(sabReject.statusCode, 200);
    assert.equal((await db.doc(`companies/${cid}/leave_ledger/LREJ_${sabId2}`).get()).exists, false);

    // 4d. Submit + Approve + Approved-Leave Cancellation Reversal of custom unpaid SAB
    const sabSubmit3 = await callAction(emp.idToken, {
      action: 'submit_leave',
      leaveType: 'Sabbatical',
      categoryCode: 'SAB',
      fromDate: futureThu,
      toDate: futureThu,
      days: 1,
      reason: 'Sabbatical test 3 (approve then reverse)',
    });
    assert.equal(sabSubmit3.statusCode, 200);
    const sabId3 = sabSubmit3.payload.request.id;

    const sabApprove = await callAction(mgr.idToken, {
      entity: 'leave',
      requestId: sabId3,
      decision: 'Approved',
    });
    assert.equal(sabApprove.statusCode, 200);
    assert.equal((await db.doc(`companies/${cid}/leave_ledger/LUSE_${sabId3}`).get()).exists, false);
    const balAfterSabApprove = (await db.doc(`companies/${cid}/leave_balances/EMP_S2`).get()).data();
    assert.equal(balAfterSabApprove.unpaidLeaveUsed, 1);

    // Duplicate approval must fail with 409
    const dupApprove = await callAction(mgr.idToken, {
      entity: 'leave',
      requestId: sabId3,
      decision: 'Approved',
    });
    assert.equal(dupApprove.statusCode, 409);

    // Request cancellation + approve reversal -> 0 CREV_ ledger entry, unpaidLeaveUsed restored to 0, CL untouched
    const clBeforeReverse = balAfterSabApprove.casualLeave.available;
    const sabCancelReq = await callAction(emp.idToken, {
      action: 'request_leave_cancellation',
      requestId: sabId3,
      mode: 'full',
      reason: 'Plans changed',
    });
    assert.equal(sabCancelReq.statusCode, 200);

    const sabCancelApprove = await callAction(mgr.idToken, {
      action: 'review_leave_cancellation',
      requestId: sabId3,
      decision: 'Approved',
    });
    assert.equal(sabCancelApprove.statusCode, 200);
    assert.equal((await db.doc(`companies/${cid}/leave_ledger/CREV_${sabId3}_1`).get()).exists, false);
    const balAfterSabReverse = (await db.doc(`companies/${cid}/leave_balances/EMP_S2`).get()).data();
    assert.equal(balAfterSabReverse.unpaidLeaveUsed, 0);
    assert.equal(balAfterSabReverse.casualLeave.available, clBeforeReverse);

    // 5. Sandwich leave (Fri–Mon = 4 days, approvedDates persisted, full reversal restores 4 days)
    const sandSubmit = await callAction(emp.idToken, {
      action: 'submit_leave',
      leaveType: 'Casual Leave',
      categoryCode: 'CL',
      fromDate: futureFri,
      toDate: futureNextMon,
      days: 2, // client sends wrong 2; server MUST compute 4
      reason: 'Fri-Mon sandwich test',
    });
    assert.equal(sandSubmit.statusCode, 200);
    const sandId = sandSubmit.payload.request.id;
    assert.equal(sandSubmit.payload.request.days, 4);
    assert.deepEqual(sandSubmit.payload.request.approvedDates, [futureFri, futureSat, futureSun, futureNextMon]);

    const sandApprove = await callAction(mgr.idToken, {
      entity: 'leave',
      requestId: sandId,
      decision: 'Approved',
    });
    assert.equal(sandApprove.statusCode, 200);
    const luseSand = (await db.doc(`companies/${cid}/leave_ledger/LUSE_${sandId}`).get()).data();
    assert.equal(luseSand.daysDelta, -4);
    assert.equal(luseSand.reservedDelta, -4);

    // Cancel all 4 dates -> CREV_ restores +4
    const sandCancelReq = await callAction(emp.idToken, {
      action: 'request_leave_cancellation',
      requestId: sandId,
      mode: 'full',
      reason: 'Cancel full 4-day sandwich leave',
    });
    assert.equal(sandCancelReq.statusCode, 200);
    const sandCancelApprove = await callAction(admin.idToken, {
      action: 'review_leave_cancellation',
      requestId: sandId,
      decision: 'Approved',
    });
    assert.equal(sandCancelApprove.statusCode, 200);
    const crevSand = (await db.doc(`companies/${cid}/leave_ledger/CREV_${sandId}_1`).get()).data();
    assert.equal(crevSand.daysDelta, 4);

    // 6. Sandwich leave Sat–Mon = 3 days (inclusive calendar-day rule)
    const satMonStart = nextWeekdayIso(addDaysIso(futureNextWed, 1), 6); // Saturday
    const satMonEnd = addDaysIso(satMonStart, 2); // Monday
    const satMonSubmit = await callAction(emp.idToken, {
      action: 'submit_leave',
      leaveType: 'Casual Leave',
      categoryCode: 'CL',
      fromDate: satMonStart,
      toDate: satMonEnd,
      days: 1,
      reason: 'Sat-Mon sandwich test',
    });
    assert.equal(satMonSubmit.statusCode, 200);
    assert.equal(satMonSubmit.payload.request.days, 3);
    assert.deepEqual(satMonSubmit.payload.request.approvedDates, [
      satMonStart,
      addDaysIso(satMonStart, 1),
      satMonEnd,
    ]);
  }
);
