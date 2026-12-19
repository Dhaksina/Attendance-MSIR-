import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const jiti = require('jiti')(import.meta.url);

const {
  isCompOffCreditEligibleForLeave,
  isLegacyRetrospectiveCompOffCredit,
  summarizeCompOffCredits,
} = jiti('../src/utils/compOffHelpers.ts');

const hasEmulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST);

function parseHostPort(raw, defaultHost, defaultPort) {
  if (!raw) return { host: defaultHost, port: defaultPort };
  const [host, port] = raw.split(':');
  return { host: host || defaultHost, port: Number(port || defaultPort) };
}

async function callApi(handler, { method = 'POST', token, body }) {
  let statusCode = 200;
  let jsonBody = null;
  const req = {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body,
    query: {},
    socket: { remoteAddress: '127.0.0.1' },
  };
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    setHeader() {},
    json(payload) {
      jsonBody = payload;
      return this;
    },
    send(payload) {
      if (typeof payload === 'string') {
        try {
          jsonBody = JSON.parse(payload);
        } catch {
          jsonBody = payload;
        }
      } else {
        jsonBody = payload;
      }
      return this;
    },
    end(payload) {
      if (payload !== undefined && typeof payload === 'string') {
        try {
          jsonBody = JSON.parse(payload);
        } catch {
          jsonBody = payload;
        }
      }
      return this;
    },
  };
  await handler(req, res);
  return { statusCode, body: jsonBody };
}

test('Unified Comp Off Helper Rules: eligibility, legacy retrospective detection, and ledger summary', () => {
  const credit = {
    id: 'COMP_EARN_E1_2026-12-06',
    earnedDate: '2026-12-06',
    awardedDate: '2026-12-07',
    status: 'Available',
  };
  assert.equal(isCompOffCreditEligibleForLeave(credit, '2026-12-10', '2026-12-07'), true);
  assert.equal(isCompOffCreditEligibleForLeave(credit, '2026-12-04', '2026-12-07'), false); // before award
  assert.equal(isCompOffCreditEligibleForLeave(credit, '2026-12-07', '2026-12-07'), false); // same day as award
  assert.equal(isCompOffCreditEligibleForLeave(credit, '2027-01-05', '2026-12-07'), false); // different month

  const legacy = {
    id: 'COMP_EARN_EMP41001_2026-12-13',
    earnedDate: '2026-12-13',
    usedDate: '2026-12-10',
    status: 'Used',
  };
  assert.equal(isLegacyRetrospectiveCompOffCredit(legacy), true);

  const summary = summarizeCompOffCredits([
    credit,
    legacy,
    { status: 'Paid' },
    { status: 'Expired' },
    { status: 'Rejected' },
  ]);
  assert.deepEqual(summary, {
    earned: 4,
    available: 1,
    used: 1,
    paidOut: 1,
    expired: 1,
    rejected: 1,
  });
});

test(
  'Emulator: All 12 Unified Comp Off & Month-End Payout Scenarios',
  { skip: !hasEmulator },
  async () => {
    const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'attendancemsir';
    const { host: authHost, port: authPort } = parseHostPort(process.env.FIREBASE_AUTH_EMULATOR_HOST, '127.0.0.1', 9099);

    const { getAdminAuth, getAdminDb } = jiti('../api/_lib/firebaseAdmin.ts');
    const compOffHandler = jiti('../api/attendance/comp-off.ts').default;
    const approvalsHandler = jiti('../api/approvals/action.ts').default;
    const adminDb = getAdminDb();
    const adminAuth = getAdminAuth();
    const { initializeApp, deleteApp } = jiti('firebase/app');
    const { getAuth, connectAuthEmulator, signInWithCustomToken } = jiti('firebase/auth');

    const suffix = `B410_${Date.now()}`;
    const compA = `COMP_A_${suffix}`;
    const compB = `COMP_B_${suffix}`;
    const uidEmpA = `uid_empa_${suffix}`;
    const uidEmpA2 = `uid_empa2_${suffix}`;
    const uidMgrA = `uid_mgra_${suffix}`;
    const uidAdmA = `uid_adma_${suffix}`;
    const uidAdmB = `uid_admb_${suffix}`;
    const apps = [];

    const signInIdToken = async (name, uid, claims) => {
      await adminAuth.createUser({ uid }).catch(() => {});
      await adminAuth.setCustomUserClaims(uid, claims);
      const customToken = await adminAuth.createCustomToken(uid, claims);
      const app = initializeApp({ apiKey: 'emulator-key', projectId: PROJECT_ID }, `${name}_${suffix}`);
      apps.push(app);
      const auth = getAuth(app);
      connectAuthEmulator(auth, `http://${authHost}:${authPort}`, { disableWarnings: true });
      const cred = await signInWithCustomToken(auth, customToken);
      return cred.user.getIdToken();
    };

    try {
      await adminDb.doc(`companies/${compA}`).set({ companyId: compA, companyName: 'B410 A', status: 'Active' });
      await adminDb.doc(`companies/${compB}`).set({ companyId: compB, companyName: 'B410 B', status: 'Active' });
      await adminDb.doc(`companies/${compA}/settings/attendance`).set({
        weeklyOffDays: [0],
        holidays: [],
        timezone: 'Asia/Kolkata',
      });

      await adminDb.doc(`companies/${compA}/employees/MGR1`).set({
        companyId: compA, employeeId: 'MGR1', fullName: 'Manager A', status: 'Active', role: 'manager', isManager: true, authUid: uidMgrA, joiningDate: '2024-01-01',
      });
      await adminDb.doc(`companies/${compA}/employees/ADM1`).set({
        companyId: compA, employeeId: 'ADM1', fullName: 'Admin A', status: 'Active', role: 'admin', isAdmin: true, authUid: uidAdmA, joiningDate: '2024-01-01',
      });
      await adminDb.doc(`companies/${compA}/employees/EMP1`).set({
        companyId: compA, employeeId: 'EMP1', fullName: 'Emp One', status: 'Active', role: 'employee', managerEmployeeId: 'MGR1', authUid: uidEmpA, joiningDate: '2024-01-01', grossSalary: 30000, grossSalaryPaise: 3000000,
      });
      await adminDb.doc(`companies/${compA}/employees/EMP2`).set({
        companyId: compA, employeeId: 'EMP2', fullName: 'Emp Two', status: 'Active', role: 'employee', managerEmployeeId: 'MGR1', authUid: uidEmpA2, joiningDate: '2024-01-01', grossSalary: 45000, grossSalaryPaise: 4500000,
      });
      await adminDb.doc(`companies/${compB}/employees/ADMB`).set({
        companyId: compB, employeeId: 'ADMB', fullName: 'Admin B', status: 'Active', role: 'admin', isAdmin: true, authUid: uidAdmB, joiningDate: '2024-01-01',
      });

      const emp1Token = await signInIdToken('emp1', uidEmpA, { companyId: compA, employeeId: 'EMP1', role: 'employee' });
      const emp2Token = await signInIdToken('emp2', uidEmpA2, { companyId: compA, employeeId: 'EMP2', role: 'employee' });
      const mgrToken = await signInIdToken('mgr', uidMgrA, { companyId: compA, employeeId: 'MGR1', role: 'manager' });
      const admAToken = await signInIdToken('adma', uidAdmA, { companyId: compA, employeeId: 'ADM1', role: 'admin' });
      const admBToken = await signInIdToken('admb', uidAdmB, { companyId: compB, employeeId: 'ADMB', role: 'admin' });

      // Seed Sunday Dec 6, 2026 attendance for EMP1
      await adminDb.doc(`companies/${compA}/attendance/EMP1_2026-12-06`).set({
        id: 'EMP1_2026-12-06', companyId: compA, employeeId: 'EMP1', date: '2026-12-06', status: 'Present', checkIn: '09:00 AM', checkOut: '05:30 PM',
      });

      // 1. Sunday work approved -> 1 credit awarded
      const earn1 = await callApi(compOffHandler, {
        token: mgrToken,
        body: { action: 'earn_sunday', employeeId: 'EMP1', date: '2026-12-06' },
      });
      assert.equal(earn1.statusCode, 200);
      assert.equal(earn1.body.credit.status, 'Available');

      // 2. Duplicate approval -> 409
      const dupEarn = await callApi(compOffHandler, {
        token: mgrToken,
        body: { action: 'earn_sunday', employeeId: 'EMP1', date: '2026-12-06' },
      });
      assert.equal(dupEarn.statusCode, 409);

      // Force awardedDate to 2026-12-07 for deterministic same-month testing (Dec 10..Dec 18)
      await adminDb.doc(`companies/${compA}/comp_off_ledger/COMP_EARN_EMP1_2026-12-06`).update({
        awardedDate: '2026-12-07',
        createdAt: '2026-12-07T10:00:00.000Z',
      });

      // 4. Leave before credit award (2026-12-04 < 2026-12-07) -> rejected 400
      const beforeAward = await callApi(approvalsHandler, {
        token: emp1Token,
        body: { action: 'submit_leave', leaveType: 'Compensatory Off', fromDate: '2026-12-04', toDate: '2026-12-04', reason: 'Retrospective attempt' },
      });
      assert.equal(beforeAward.statusCode, 400);

      // 5. Leave in different month (2027-01-05) -> rejected 400
      const diffMonth = await callApi(approvalsHandler, {
        token: emp1Token,
        body: { action: 'submit_leave', leaveType: 'Compensatory Off', fromDate: '2027-01-05', toDate: '2027-01-05', reason: 'Next month attempt' },
      });
      assert.equal(diffMonth.statusCode, 400);

      // 3. Credit used for future leave in same month (2026-12-10) -> consumed, no payout
      const validSub = await callApi(approvalsHandler, {
        token: emp1Token,
        body: { action: 'submit_leave', leaveType: 'Compensatory Off', fromDate: '2026-12-10', toDate: '2026-12-10', reason: 'Comp off leave' },
      });
      assert.equal(validSub.statusCode, 200);
      const validApp = await callApi(approvalsHandler, {
        token: mgrToken,
        body: { action: 'decide', entity: 'leave', requestId: validSub.body.request.id, decision: 'Approved' },
      });
      assert.equal(validApp.statusCode, 200);
      const usedCredit = (await adminDb.doc(`companies/${compA}/comp_off_ledger/COMP_EARN_EMP1_2026-12-06`).get()).data();
      assert.equal(usedCredit.status, 'Used');
      assert.equal(usedCredit.usedDate, '2026-12-10');

      // 8. Used credit cannot be paid out
      const payUsed = await callApi(compOffHandler, {
        token: admAToken,
        body: { action: 'generate_payout', employeeId: 'EMP1', monthKey: '2026-12' },
      });
      assert.equal(payUsed.statusCode, 400);

      // 6 & 9 & 10. EMP2 earns 2 unused credits in Nov 2026, salary updated to 60,000 -> payout = 2 * (60000/30) = 4,000 INR (400,000 paise)
      await adminDb.doc(`companies/${compA}/attendance/EMP2_2026-11-08`).set({
        id: 'EMP2_2026-11-08', companyId: compA, employeeId: 'EMP2', date: '2026-11-08', status: 'Present', checkIn: '09:00 AM', checkOut: '05:30 PM',
      });
      await adminDb.doc(`companies/${compA}/attendance/EMP2_2026-11-15`).set({
        id: 'EMP2_2026-11-15', companyId: compA, employeeId: 'EMP2', date: '2026-11-15', status: 'Present', checkIn: '09:00 AM', checkOut: '05:30 PM',
      });
      await callApi(compOffHandler, { token: mgrToken, body: { action: 'earn_sunday', employeeId: 'EMP2', date: '2026-11-08' } });
      await callApi(compOffHandler, { token: mgrToken, body: { action: 'earn_sunday', employeeId: 'EMP2', date: '2026-11-15' } });
      await adminDb.doc(`companies/${compA}/employees/EMP2`).update({ grossSalary: 60000, grossSalaryPaise: 6000000 });

      const novPayout = await callApi(compOffHandler, {
        token: admAToken,
        body: { action: 'generate_payout', employeeId: 'EMP2', monthKey: '2026-11' },
      });
      assert.equal(novPayout.statusCode, 200);
      assert.equal(novPayout.body.payout.creditsPaidCount, 2);
      assert.equal(novPayout.body.payout.totalPayoutPaise, 400000);

      const paidCredit = (await adminDb.doc(`companies/${compA}/comp_off_ledger/COMP_EARN_EMP2_2026-11-08`).get()).data();
      assert.equal(paidCredit.status, 'Paid');
      assert.ok(paidCredit.expiredAt);

      // 7. Paid-out credit cannot be used again
      const usePaid = await callApi(approvalsHandler, {
        token: emp2Token,
        body: { action: 'submit_leave', leaveType: 'Compensatory Off', fromDate: '2026-11-20', toDate: '2026-11-20', reason: 'Attempt on paid credit' },
      });
      assert.equal(usePaid.statusCode, 400);

      // 11. Tenant isolation: Admin B cannot access or generate payout for compA
      const crossTenant = await callApi(compOffHandler, {
        token: admBToken,
        body: { action: 'generate_payout', companyId: compA, employeeId: 'EMP2', monthKey: '2026-11' },
      });
      assert.equal(crossTenant.statusCode, 403);

      // 12. Concurrent leave approval vs month-end payout on single completed-month (Oct 2026) credit -> no double transaction
      await adminDb.doc(`companies/${compA}/attendance/EMP2_2026-10-04`).set({
        id: 'EMP2_2026-10-04', companyId: compA, employeeId: 'EMP2', date: '2026-10-04', status: 'Present', checkIn: '09:00 AM', checkOut: '05:30 PM',
      });
      await callApi(compOffHandler, { token: mgrToken, body: { action: 'earn_sunday', employeeId: 'EMP2', date: '2026-10-04' } });
      await adminDb.doc(`companies/${compA}/comp_off_ledger/COMP_EARN_EMP2_2026-10-04`).update({
        awardedDate: '2026-10-05',
        createdAt: '2026-10-05T10:00:00.000Z',
      });
      const octLeaveSub = await callApi(approvalsHandler, {
        token: emp2Token,
        body: { action: 'submit_leave', leaveType: 'Compensatory Off', fromDate: '2026-10-10', toDate: '2026-10-10', reason: 'Concurrent test' },
      });
      assert.equal(octLeaveSub.statusCode, 200, JSON.stringify(octLeaveSub.body));

      const [rLeave, rPayout] = await Promise.all([
        callApi(approvalsHandler, {
          token: mgrToken,
          body: { action: 'decide', entity: 'leave', requestId: octLeaveSub.body.request.id, decision: 'Approved' },
        }),
        callApi(compOffHandler, {
          token: admAToken,
          body: { action: 'generate_payout', employeeId: 'EMP2', monthKey: '2026-10' },
        }),
      ]);
      const statuses = [rLeave.statusCode, rPayout.statusCode].sort((a, b) => a - b);
      assert.equal(statuses[0], 200, JSON.stringify({ rLeave, rPayout }));
      assert.ok(statuses[1] === 400 || statuses[1] === 409, `Expected one concurrent branch to reject cleanly, got ${statuses}`);
    } finally {
      for (const app of apps) {
        await deleteApp(app).catch(() => {});
      }
    }
  }
);
