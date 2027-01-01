import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const jiti = require('jiti')(import.meta.url, { interopDefault: true });
const unwrapDefault = (m) => (m && typeof m === 'object' && 'default' in m ? m.default : m);

const { getAdminAuth, getAdminDb } = jiti('../api/_lib/firebaseAdmin.ts');
const {
  dispatchNotificationSafely,
  NotificationDispatcher,
  retryFailedNotifications,
} = jiti('../api/_lib/notificationService.ts');
const {
  handleLeaveSchedulerRequest,
  processCompanyLeaveCredits,
  runCronLeaveCredits,
} = jiti('../api/admin/_leaveCreditEngine.ts');
const { acquireCompanyLeaveLock, releaseCompanyLeaveLock } = jiti('../api/admin/_leaveFoundation.ts');
const {
  approveAllocationProposal,
  initiateCompanyAllocationCycle,
  processCarryForwardExpiry,
  rejectAllocationProposal,
} = jiti('../api/admin/_leaveSettlementEngine.ts');
const { normalizeLeaveCategoryPolicyConfig } = jiti('../src/utils/leavePolicyEngine.ts');
const compOffHandler = unwrapDefault(jiti('../api/attendance/comp-off.ts'));

const hasEmulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST);

function getAuthEmuBase() {
  const host = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
  return `http://${host.replace(/^https?:\/\//, '')}`;
}

async function createAuthUser(email, customClaims, password = 'Password123!') {
  const authBase = getAuthEmuBase();
  const res = await fetch(`${authBase}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  const data = await res.json();
  assert.ok(data.localId, `signUp failed: ${JSON.stringify(data)}`);
  await getAdminAuth().setCustomUserClaims(data.localId, customClaims);

  const signInRes = await fetch(
    `${authBase}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake-key`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    }
  );
  const signInData = await signInRes.json();
  assert.ok(signInData.idToken, `signIn failed: ${JSON.stringify(signInData)}`);
  return { localId: data.localId, idToken: signInData.idToken };
}

async function callHandler(handler, method, token, query = {}, body = {}) {
  let statusCode = 200;
  let payload = null;
  await handler(
    {
      method,
      url: `/api/test?${new URLSearchParams(query).toString()}`,
      query,
      headers: token ? { authorization: `Bearer ${token}` } : {},
      body,
    },
    {
      setHeader() {
        return this;
      },
      status(c) {
        statusCode = c;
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
      end() {
        return this;
      },
    }
  );
  return { statusCode, payload };
}

test(
  'L5-C Stage 2 Emulator: Credit failure/deferral notifications, duplicate prevention, and Super Admin PII isolation',
  { skip: !hasEmulator },
  async () => {
    const db = getAdminDb();
    const cidLocked = `COMP_L5C2_LOCK_${Date.now()}`;
    const cidBadTz = `COMP_L5C2_TZ_${Date.now()}`;
    const cidOther = `COMP_L5C2_OTH_${Date.now()}`;

    const saUser = await createAuthUser(`sa_l5c2_${Date.now()}@test.local`, {
      role: 'super_admin',
      superAdminId: 'SA_L5C2',
      authVersion: 1,
    });
    await db.doc('sys_super_admins/SA_L5C2').set({
      superAdminId: 'SA_L5C2',
      role: 'super_admin',
      status: 'Active',
      authUid: saUser.localId,
      authVersion: 1,
    });

    const admLocked = await createAuthUser(`adm_l5c2_${Date.now()}@test.local`, {
      companyId: cidLocked,
      employeeId: 'ADM_LOCK',
      role: 'admin',
      authVersion: 1,
    });
    await db.doc(`companies/${cidLocked}`).set({ companyId: cidLocked, name: 'Locked Co', status: 'Active' });
    await db.doc(`companies/${cidLocked}/settings/leave_policy`).set({
      companyId: cidLocked,
      versionId: 'LPV_LOCK',
      activeVersionId: 'LPV_LOCK',
      effectiveFrom: '2026-01-01',
      leaveYearType: 'jan_dec',
      leaveYearStartMonth: 1,
      leaveYearStartDay: 1,
      categories: [
        normalizeLeaveCategoryPolicyConfig({
          code: 'CL',
          name: 'Casual Leave',
          enabled: true,
          isPaid: true,
          annualEntitlement: 12,
          creditFrequency: 'monthly',
          creditTiming: 'cycle_start',
          allocationFrequency: 'yearly',
        }),
      ],
    });
    await db.doc(`companies/${cidLocked}/employees/ADM_LOCK`).set({
      employeeId: 'ADM_LOCK',
      role: 'admin',
      status: 'Active',
      authUid: admLocked.localId,
    });

    await db.doc(`companies/${cidBadTz}`).set({ companyId: cidBadTz, name: 'Bad TZ Co', status: 'Active' });
    await db.doc(`companies/${cidBadTz}/settings/attendance`).set({ timezone: 'Invalid/Zone' });

    const admOther = await createAuthUser(`adm_oth_${Date.now()}@test.local`, {
      companyId: cidOther,
      employeeId: 'ADM_OTH',
      role: 'admin',
      authVersion: 1,
    });
    await db.doc(`companies/${cidOther}`).set({ companyId: cidOther, name: 'Other Co', status: 'Active' });
    await db.doc(`companies/${cidOther}/employees/ADM_OTH`).set({
      employeeId: 'ADM_OTH',
      role: 'admin',
      status: 'Active',
      authUid: admOther.localId,
    });

    await acquireCompanyLeaveLock(db, {
      companyId: cidLocked,
      runId: 'HOLD_L5C2',
      ownerExecId: 'OWNER_L5C2',
      operationType: 'leave_cutover',
      lockTtlMs: 30_000,
    });

    const cron1 = await runCronLeaveCredits({
      sweepKey: '2026-05-01',
      targetDate: '2026-05-01',
      companyPageSize: 50,
      maxExecutionMs: 10_000,
    });
    assert.ok(cron1.lockedCompanyIds.includes(cidLocked));
    assert.ok(cron1.failedCompanyIds.includes(cidBadTz));

    // Locked company admin notified of deferral; other tenant never notified
    const lockedNotifs = await db
      .collection(`companies/${cidLocked}/notifications`)
      .where('eventType', '==', 'LEAVE_CREDIT_RUN_DEFERRED')
      .get();
    assert.equal(lockedNotifs.size, 1);

    const otherNotifs = await db.collection(`companies/${cidOther}/notifications`).get();
    assert.equal(otherNotifs.size, 0);

    // Super Admin notified in PLATFORM without employee PII
    const saNotifs = await db
      .collection('companies/PLATFORM/notifications')
      .where('recipientUid', '==', saUser.localId)
      .where('entityId', '==', '2026-05-01')
      .where('eventType', '==', 'LEAVE_CREDIT_CRON_ISSUES')
      .get();
    assert.equal(saNotifs.size, 1);

    // Re-run same sweepKey -> idempotency prevents duplicate notifications
    await runCronLeaveCredits({
      sweepKey: '2026-05-01',
      targetDate: '2026-05-01',
      companyPageSize: 50,
      maxExecutionMs: 10_000,
    });
    const lockedNotifsAfter = await db
      .collection(`companies/${cidLocked}/notifications`)
      .where('eventType', '==', 'LEAVE_CREDIT_RUN_DEFERRED')
      .get();
    assert.equal(lockedNotifsAfter.size, 1);

    await releaseCompanyLeaveLock(db, cidLocked, 'OWNER_L5C2');
  }
);

test(
  'L5-C Stage 2 Emulator: L3 settlement lifecycle & carry-forward expiry notifications with idempotency',
  { skip: !hasEmulator },
  async () => {
    const db = getAdminDb();
    const cid = `COMP_L5C2_L3_${Date.now()}`;

    const [admUser, empUser1, empUser2] = await Promise.all([
      createAuthUser(`adm_l3_${Date.now()}@test.local`, {
        companyId: cid,
        employeeId: 'ADM_L3',
        role: 'admin',
        authVersion: 1,
      }),
      createAuthUser(`emp1_l3_${Date.now()}@test.local`, {
        companyId: cid,
        employeeId: 'EMP_L3_1',
        role: 'employee',
        authVersion: 1,
      }),
      createAuthUser(`emp2_l3_${Date.now()}@test.local`, {
        companyId: cid,
        employeeId: 'EMP_L3_2',
        role: 'employee',
        authVersion: 1,
      }),
    ]);

    const policy = {
      companyId: cid,
      versionId: 'LPV_L3_1',
      activeVersionId: 'LPV_L3_1',
      effectiveFrom: '2026-01-01',
      leaveYearType: 'jan_dec',
      leaveYearStartMonth: 1,
      leaveYearStartDay: 1,
      sandwichLeaveEnabled: false,
      allowHalfDay: true,
      allowBackdated: true,
      requiresApproval: true,
      probationPolicy: {
        enabled: false,
        durationMonths: 0,
        blockPaidLeaveDuringProbation: false,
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
          enabled: true,
          isPaid: true,
          annualEntitlement: 12,
          creditFrequency: 'monthly',
          creditTiming: 'cycle_start',
          allocationFrequency: 'yearly',
          carryForwardEnabled: true,
          maxCarryForwardDays: 5,
          encashable: true,
          maxBalance: 15,
          isCustom: false,
        }),
      ],
    };

    await db.doc(`companies/${cid}`).set({ companyId: cid, name: 'L3 Notif Co', status: 'Active' });
    await db.doc(`companies/${cid}/settings/leave_policy`).set(policy);
    await db.doc(`companies/${cid}/settings/leave_policy/versions/LPV_L3_1`).set({
      versionId: 'LPV_L3_1',
      effectiveFrom: '2026-01-01',
      policy,
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    await db.doc(`companies/${cid}/employees/ADM_L3`).set({
      employeeId: 'ADM_L3',
      role: 'admin',
      status: 'Active',
      authUid: admUser.localId,
    });

    for (const [empId, uid] of [
      ['EMP_L3_1', empUser1.localId],
      ['EMP_L3_2', empUser2.localId],
    ]) {
      await db.doc(`companies/${cid}/employees/${empId}`).set({
        employeeId: empId,
        role: 'employee',
        status: 'Active',
        authUid: uid,
      });
      await db.doc(`companies/${cid}/leave_balances/${empId}`).set({
        companyId: cid,
        employeeId: empId,
        categories: {
          CL: {
            available: 4,
            creditedTotal: 4,
            used: 0,
            pendingReserved: 0,
            encashed: 0,
            carriedForward: 0,
            expired: 0,
            lwp: 0,
            annualEntitlement: 12,
          },
        },
        casualLeave: { available: 4, total: 4, used: 0 },
      });
      await db.doc(`companies/${cid}/leave_ledger/CRED_${empId}`).set({
        id: `CRED_${empId}`,
        companyId: cid,
        employeeId: empId,
        categoryCode: 'CL',
        leaveYearKey: 'CY2026',
        periodKey: 'CY2026',
        txType: 'CREDIT',
        daysDelta: 4,
        policyVersionId: 'LPV_L3_1',
        createdAt: '2026-01-01T00:00:00.000Z',
      });
    }

    const cycleRes = await initiateCompanyAllocationCycle({
      db,
      companyId: cid,
      targetDate: '2026-12-31',
      executedBy: 'ADM_L3',
    });
    assert.equal(cycleRes.draftCreatedCount, 2);

    const admNotifs = await db
      .collection(`companies/${cid}/notifications`)
      .where('recipientUid', '==', admUser.localId)
      .where('eventType', '==', 'LEAVE_SETTLEMENT_CYCLE_STATUS')
      .get();
    assert.equal(admNotifs.size, 1);

    const propsSnap = await db.collection(`companies/${cid}/leave_settlement_proposals`).get();
    const prop1 = propsSnap.docs.find((d) => d.data().employeeId === 'EMP_L3_1')?.id;
    const prop2 = propsSnap.docs.find((d) => d.data().employeeId === 'EMP_L3_2')?.id;
    assert.ok(prop1 && prop2);

    await approveAllocationProposal({ db, companyId: cid, proposalId: prop1, actorId: 'ADM_L3' });
    await rejectAllocationProposal({
      db,
      companyId: cid,
      proposalId: prop2,
      actorId: 'ADM_L3',
      reviewRemarks: 'Hold for reconciliation',
    });

    const emp1Approved = await db
      .collection(`companies/${cid}/notifications`)
      .where('recipientUid', '==', empUser1.localId)
      .where('eventType', '==', 'LEAVE_SETTLEMENT_APPROVED')
      .get();
    assert.equal(emp1Approved.size, 1);

    const emp2Rejected = await db
      .collection(`companies/${cid}/notifications`)
      .where('recipientUid', '==', empUser2.localId)
      .where('eventType', '==', 'LEAVE_SETTLEMENT_REJECTED')
      .get();
    assert.equal(emp2Rejected.size, 1);

    // Seed expired carry-forward for EMP_L3_1 only
    await db.doc(`companies/${cid}/leave_balances/EMP_L3_1`).set(
      {
        categories: {
          CL: {
            available: 3,
            creditedTotal: 3,
            used: 0,
            pendingReserved: 0,
            encashed: 0,
            carriedForward: 3,
            expired: 0,
            lwp: 0,
            annualEntitlement: 12,
          },
        },
        casualLeave: { available: 3, total: 3, used: 0 },
      },
      { merge: true }
    );
    await db.doc(`companies/${cid}/leave_ledger/CF_EXP_SEED_1`).set({
      id: 'CF_EXP_SEED_1',
      companyId: cid,
      employeeId: 'EMP_L3_1',
      categoryCode: 'CL',
      leaveYearKey: 'CY2026',
      periodKey: 'CY2026',
      txType: 'CARRY_FORWARD_IN',
      daysDelta: 3,
      expiryDate: '2026-03-31',
      policyVersionId: 'LPV_L3_1',
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    const expRes = await processCarryForwardExpiry({
      db,
      companyId: cid,
      targetDate: '2026-04-01',
      executedBy: 'ADM_L3',
    });
    assert.equal(expRes.expiredCount, 1);

    const emp1Expiry = await db
      .collection(`companies/${cid}/notifications`)
      .where('recipientUid', '==', empUser1.localId)
      .where('eventType', '==', 'LEAVE_CARRY_FORWARD_EXPIRED')
      .get();
    assert.equal(emp1Expiry.size, 1);

    const emp2Expiry = await db
      .collection(`companies/${cid}/notifications`)
      .where('recipientUid', '==', empUser2.localId)
      .where('eventType', '==', 'LEAVE_CARRY_FORWARD_EXPIRED')
      .get();
    assert.equal(emp2Expiry.size, 0);
  }
);

test(
  'L5-C Stage 2 Emulator: Comp Off payout -> reversal -> regenerated payout produces 3 distinct notifications (D-3 & D-4)',
  { skip: !hasEmulator },
  async () => {
    const db = getAdminDb();
    const cid = `COMP_L5C2_CO_${Date.now()}`;
    const [admUser, empUser] = await Promise.all([
      createAuthUser(`adm_co_${Date.now()}@test.local`, {
        companyId: cid,
        employeeId: 'ADM_CO',
        role: 'admin',
        authVersion: 1,
      }),
      createAuthUser(`emp_co_${Date.now()}@test.local`, {
        companyId: cid,
        employeeId: 'EMP_CO_1',
        role: 'employee',
        authVersion: 1,
      }),
    ]);

    await db.doc(`companies/${cid}`).set({ companyId: cid, name: 'CompOff Co', status: 'Active' });
    await db.doc(`companies/${cid}/employees/ADM_CO`).set({
      employeeId: 'ADM_CO',
      role: 'admin',
      status: 'Active',
      authUid: admUser.localId,
    });
    await db.doc(`companies/${cid}/employees/EMP_CO_1`).set({
      employeeId: 'EMP_CO_1',
      fullName: 'Comp Off Emp',
      role: 'employee',
      status: 'Active',
      grossSalary: 30000,
      authUid: empUser.localId,
    });
    await db.doc(`companies/${cid}/comp_off_ledger/CO_1`).set({
      id: 'CO_1',
      companyId: cid,
      employeeId: 'EMP_CO_1',
      earnedDate: '2026-10-11',
      status: 'Available',
      days: 1,
      createdAt: '2026-10-11T10:00:00.000Z',
    });

    // 1. Generate payout for completed month 2026-10
    const gen1 = await callHandler(compOffHandler, 'POST', admUser.idToken, {}, {
      action: 'generate_payout',
      employeeId: 'EMP_CO_1',
      monthKey: '2026-10',
      creditIds: ['CO_1'],
      payPerCredit: 1000,
    });
    assert.equal(gen1.statusCode, 200);
    const payoutId = gen1.payload.payout.id;

    // 2. Reverse payout
    const rev1 = await callHandler(compOffHandler, 'POST', admUser.idToken, {}, {
      action: 'reverse_payout',
      payoutId,
      reason: 'Payroll correction required',
    });
    assert.equal(rev1.statusCode, 200);

    // Ensure distinct timestamp for regenerated payout
    await new Promise((r) => setTimeout(r, 15));

    // 3. Regenerate payout for same employee & month
    const gen2 = await callHandler(compOffHandler, 'POST', admUser.idToken, {}, {
      action: 'generate_payout',
      employeeId: 'EMP_CO_1',
      monthKey: '2026-10',
      creditIds: ['CO_1'],
      payPerCredit: 1200,
    });
    assert.equal(gen2.statusCode, 200);

    const empNotifs = await db
      .collection(`companies/${cid}/notifications`)
      .where('recipientUid', '==', empUser.localId)
      .get();
    assert.equal(empNotifs.size, 3);
    const eventTypes = empNotifs.docs.map((d) => d.data().eventType).sort();
    assert.deepEqual(eventTypes, [
      'COMP_OFF_PAYOUT_GENERATED',
      'COMP_OFF_PAYOUT_GENERATED',
      'COMP_OFF_PAYOUT_REVERSED',
    ]);
  }
);

test(
  'L5-C Stage 2 Emulator: Notification failure dead-letter persistence and idempotent retry recovery (D-R1)',
  { skip: !hasEmulator },
  async () => {
    const db = getAdminDb();
    const cid = `COMP_L5C2_DLQ_${Date.now()}`;
    const failingDispatcher = new NotificationDispatcher([
      {
        channel: 'in_app',
        async deliver(_event, recipients) {
          return {
            channel: 'in_app',
            attempted: recipients.length,
            delivered: 0,
            skippedDuplicate: 0,
            failed: recipients.length,
            errors: ['simulated_transient_firestore_error'],
            failedRecipients: recipients,
          };
        },
      },
    ]);

    const res = await dispatchNotificationSafely(
      {
        eventType: 'LEAVE_SETTLEMENT_APPROVED',
        companyId: cid,
        category: 'leave',
        title: 'Settlement Approved',
        message: 'Your settlement was approved.',
        actionUrl: '/leave',
        idempotencyKey: `dlq_test_${cid}`,
      },
      [{ uid: 'UID_DLQ_1', employeeId: 'EMP_DLQ_1', role: 'employee' }],
      { db, dispatcher: failingDispatcher }
    );
    assert.equal(res?.[0]?.failed, 1);

    const dlqSnap = await db.collection(`companies/${cid}/notification_failures`).get();
    assert.equal(dlqSnap.size, 1);
    assert.equal(dlqSnap.docs[0].data().status, 'pending_retry');

    const retry1 = await retryFailedNotifications(db, cid);
    assert.equal(retry1.attempted, 1);
    assert.equal(retry1.resolved, 1);
    assert.equal(retry1.delivered, 1);

    const notifsAfter = await db.collection(`companies/${cid}/notifications`).get();
    assert.equal(notifsAfter.size, 1);

    const dlqAfter = await db.collection(`companies/${cid}/notification_failures`).get();
    assert.equal(dlqAfter.docs[0].data().status, 'resolved');

    // Second retry run is a clean no-op
    const retry2 = await retryFailedNotifications(db, cid);
    assert.equal(retry2.attempted, 0);

    // 5-attempt exhaustion & concurrent lease protection
    const exhaustRes = await dispatchNotificationSafely(
      {
        eventType: 'LEAVE_SETTLEMENT_REJECTED',
        companyId: cid,
        category: 'leave',
        title: 'Exhaust Test',
        message: 'Testing 5-attempt cap.',
        actionUrl: '/leave',
        idempotencyKey: `dlq_exhaust_${cid}`,
      },
      [{ uid: 'UID_EXH_1', employeeId: 'EMP_EXH_1', role: 'employee' }],
      { db, dispatcher: failingDispatcher }
    );
    assert.equal(exhaustRes?.[0]?.failed, 1);

    const exhSnap = await db
      .collection(`companies/${cid}/notification_failures`)
      .where('idempotencyKey', '==', `dlq_exhaust_${cid}`)
      .get();
    const exhRef = exhSnap.docs[0].ref;

    // Concurrent lease skips locked record
    await exhRef.set({ retryClaimedBy: 'OTHER_WORKER', retryLeaseUntilMs: Date.now() + 30_000 }, { merge: true });
    const lockedRetry = await retryFailedNotifications(db, cid, 10, { dispatcher: failingDispatcher });
    assert.equal(lockedRetry.skippedLocked, 1);
    assert.equal(lockedRetry.attempted, 0);

    // Clear lease and run 4 retries (attempts 2, 3, 4, 5 -> exhausted at 5)
    await exhRef.set({ retryClaimedBy: null, retryLeaseUntilMs: 0 }, { merge: true });
    for (let a = 2; a <= 5; a += 1) {
      const r = await retryFailedNotifications(db, cid, 10, { dispatcher: failingDispatcher });
      assert.equal(r.attempted, 1);
      if (a < 5) {
        assert.equal(r.exhausted, 0);
        assert.equal((await exhRef.get()).data().status, 'pending_retry');
      } else {
        assert.equal(r.exhausted, 1);
        assert.equal((await exhRef.get()).data().status, 'exhausted');
      }
    }
    const afterExhaust = await retryFailedNotifications(db, cid, 10, { dispatcher: failingDispatcher });
    assert.equal(afterExhaust.attempted, 0);
  }
);

test(
  'L5-C Stage 2 Remediation Emulator: Scheduler invokes tenant & PLATFORM DLQ retries with strict isolation and read/readAt preservation',
  { skip: !hasEmulator },
  async () => {
    const db = getAdminDb();
    const cidA = `COMP_DLQ_A_${Date.now()}`;
    const cidB = `COMP_DLQ_B_${Date.now()}`;

    const admA = await createAuthUser(`adm_dlqa_${Date.now()}@test.local`, {
      companyId: cidA,
      employeeId: 'ADM_A',
      role: 'admin',
      authVersion: 1,
    });

    const policyA = {
      companyId: cidA,
      versionId: 'LPV_DLQA',
      activeVersionId: 'LPV_DLQA',
      effectiveFrom: '2026-06-01',
      leaveYearType: 'jan_dec',
      leaveYearStartMonth: 1,
      leaveYearStartDay: 1,
      categories: [
        normalizeLeaveCategoryPolicyConfig({
          code: 'CL',
          name: 'Casual Leave',
          enabled: true,
          isPaid: true,
          annualEntitlement: 12,
          creditFrequency: 'monthly',
          creditTiming: 'cycle_start',
          allocationFrequency: 'yearly',
        }),
      ],
    };
    await db.doc(`companies/${cidA}`).set({ companyId: cidA, name: 'DLQ Co A', status: 'Active' });
    await db.doc(`companies/${cidA}/settings/leave_policy`).set(policyA);
    await db.doc(`companies/${cidA}/employees/ADM_A`).set({
      employeeId: 'ADM_A',
      role: 'admin',
      status: 'Active',
      authUid: admA.localId,
    });
    await db.doc(`companies/${cidB}`).set({ companyId: cidB, name: 'DLQ Co B', status: 'Active' });

    const failingDispatcher = new NotificationDispatcher([
      {
        channel: 'in_app',
        async deliver(_event, recipients) {
          return {
            channel: 'in_app',
            attempted: recipients.length,
            delivered: 0,
            skippedDuplicate: 0,
            failed: recipients.length,
            errors: ['transient_fail'],
            failedRecipients: recipients,
          };
        },
      },
    ]);

    // Seed DLQ in Tenant A, Tenant B, and PLATFORM
    await dispatchNotificationSafely(
      {
        eventType: 'LEAVE_CREDIT_RUN_PARTIAL_FAILURE',
        companyId: cidA,
        category: 'leave',
        title: 'Tenant A Failure',
        message: 'Retry me via processCompanyLeaveCredits.',
        actionUrl: '/settings?tab=leave-policy',
        idempotencyKey: `sched_dlq_a_${cidA}`,
      },
      [{ uid: admA.localId, companyId: cidA, employeeId: 'ADM_A', role: 'admin' }],
      { db, dispatcher: failingDispatcher }
    );
    await dispatchNotificationSafely(
      {
        eventType: 'LEAVE_CREDIT_RUN_PARTIAL_FAILURE',
        companyId: cidB,
        category: 'leave',
        title: 'Tenant B Failure',
        message: 'Must remain untouched by Tenant A.',
        actionUrl: '/settings?tab=leave-policy',
        idempotencyKey: `sched_dlq_b_${cidB}`,
      },
      [{ uid: 'UID_B_ADMIN', companyId: cidB, employeeId: 'ADM_B', role: 'admin' }],
      { db, dispatcher: failingDispatcher }
    );
    await dispatchNotificationSafely(
      {
        eventType: 'LEAVE_CREDIT_CRON_DEFERRED',
        companyId: 'PLATFORM',
        scope: 'platform',
        category: 'leave',
        title: 'Platform Deferral',
        message: 'Retry via cron only.',
        actionUrl: '/super-admin-dashboard?tab=leave-governance',
        idempotencyKey: `sched_dlq_plat_${cidA}`,
      },
      [{ uid: 'UID_SA_PLAT', companyId: 'PLATFORM', role: 'super_admin' }],
      { db, dispatcher: failingDispatcher }
    );

    // Company Admin cannot target PLATFORM or cidB via leave-scheduler
    const crossRes = await callHandler(handleLeaveSchedulerRequest, 'POST', admA.idToken, { op: 'leave-scheduler' }, {
      companyId: 'PLATFORM',
      targetDate: '2026-06-01',
    });
    assert.equal(crossRes.statusCode, 403);

    // processCompanyLeaveCredits recovers cidA DLQ, leaves cidB and PLATFORM pending
    const creditRes = await processCompanyLeaveCredits({
      companyId: cidA,
      targetDate: '2026-06-01',
      executedBy: 'ADM_A',
      actorRole: 'admin',
    });
    assert.equal(creditRes.status, 'completed');

    const notifA = await db.collection(`companies/${cidA}/notifications`).get();
    assert.equal(notifA.size, 1);

    // Mark notification as read, then verify duplicate retry preserves read/readAt
    const notifDoc = notifA.docs[0];
    await notifDoc.ref.set({ read: true, readAt: '2026-06-01T12:00:00.000Z' }, { merge: true });
    const dlqA = await db.collection(`companies/${cidA}/notification_failures`).get();
    assert.equal(dlqA.docs[0].data().status, 'resolved');
    await dlqA.docs[0].ref.set(
      {
        status: 'pending_retry',
        failedRecipients: [{ uid: admA.localId, companyId: cidA, employeeId: 'ADM_A', role: 'admin' }],
      },
      { merge: true }
    );
    await retryFailedNotifications(db, cidA);
    const notifAAfterDup = await notifDoc.ref.get();
    assert.equal(notifAAfterDup.data().read, true);
    assert.equal(notifAAfterDup.data().readAt, '2026-06-01T12:00:00.000Z');

    // cidB & PLATFORM DLQs still pending
    const dlqB = await db.collection(`companies/${cidB}/notification_failures`).get();
    assert.equal(dlqB.docs[0].data().status, 'pending_retry');
    const dlqPlatBefore = await db
      .collection('companies/PLATFORM/notification_failures')
      .where('idempotencyKey', '==', `sched_dlq_plat_${cidA}`)
      .get();
    assert.equal(dlqPlatBefore.docs[0].data().status, 'pending_retry');

    // runCronLeaveCredits recovers PLATFORM DLQ without interrupting sweep
    const cronRes = await runCronLeaveCredits({
      sweepKey: '2026-06-01',
      targetDate: '2026-06-01',
      companyPageSize: 50,
      maxExecutionMs: 10_000,
    });
    assert.ok(cronRes.processedCompanies >= 1);
    const dlqPlatAfter = await db
      .collection('companies/PLATFORM/notification_failures')
      .where('idempotencyKey', '==', `sched_dlq_plat_${cidA}`)
      .get();
    assert.equal(dlqPlatAfter.docs[0].data().status, 'resolved');
  }
);
