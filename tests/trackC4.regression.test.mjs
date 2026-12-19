import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { initializeApp as initAdminApp, getApps } from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import { getFirestore as getAdminDb } from 'firebase-admin/firestore';
import { getStorage as getAdminStorage } from 'firebase-admin/storage';
import { assertFails, initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, setDoc } from 'firebase/firestore';
import jitiFactory from 'jiti';

const PROJECT_ID = 'attendancemsir';
const BUCKET_NAME = `${PROJECT_ID}.firebasestorage.app`;
const jiti = jitiFactory(import.meta.url, { interopDefault: true });

const unwrapDefault = (m) => (m && typeof m === 'object' && 'default' in m ? m.default : m);
const submitHandler = unwrapDefault(jiti('../api/claims/submit.ts'));
const reviewHandler = unwrapDefault(jiti('../api/claims/review.ts'));
const advancesHandler = unwrapDefault(jiti('../api/claims/advances.ts'));
const paymentsHandler = unwrapDefault(jiti('../api/claims/_payments.ts'));
const claimsDefaults = jiti('../src/utils/claimsDefaults.ts');

function createMockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    setHeader(k, v) {
      this.headers[k] = v;
      return this;
    },
    send(payload) {
      this.body = typeof payload === 'string' ? JSON.parse(payload) : payload;
      return this;
    },
  };
  return res;
}

async function callApi(handler, { method = 'POST', body = {}, token = null, ip = '127.0.0.1' }) {
  const req = {
    method,
    body,
    headers: token
      ? { authorization: `Bearer ${token}`, 'x-forwarded-for': ip }
      : { 'x-forwarded-for': ip },
    socket: { remoteAddress: ip },
  };
  const res = createMockRes();
  await handler(req, res);
  return res;
}

async function exchangeCustomTokenForIdToken(customToken) {
  const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  const r = await fetch(
    `http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=emulator-key`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    }
  );
  const data = await r.json();
  if (!r.ok) throw new Error(`Custom token exchange failed: ${JSON.stringify(data)}`);
  return data.idToken;
}

function getCurrentIstDateParts() {
  const ist = new Date(Date.now() + 330 * 60 * 1000);
  const yyyy = ist.getUTCFullYear();
  const mm = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(ist.getUTCDate()).padStart(2, '0');
  return {
    dateStr: `${yyyy}-${mm}-${dd}`,
    monthKey: `${yyyy}-${mm}`,
  };
}

function makeFakeReceipt(companyId, empId, claimId, expId, filename = 'bill.pdf', type = 'application/pdf') {
  const storagePath = `companies/${companyId}/claims/${empId}/${claimId}/${expId}/${filename}`;
  return {
    id: `REC_${expId}`,
    fileName: filename,
    fileType: type,
    fileSizeBytes: 512,
    storagePath,
    downloadUrl: `http://${(process.env.FIREBASE_STORAGE_EMULATOR_HOST || '127.0.0.1:9199').replace(/^https?:\/\//, '')}/v0/b/${BUCKET_NAME}/o/${encodeURIComponent(storagePath)}?alt=media&token=test`,
    uploadedAt: new Date().toISOString(),
    uploadedBy: empId,
  };
}

test('Track C4 Regression (Emulator): Site Advances, Settlement Ledgers, Instalment Payments & Rules Lockdown', async (t) => {
  if (getApps().length === 0) {
    initAdminApp({ projectId: PROJECT_ID, storageBucket: BUCKET_NAME });
  }
  const db = getAdminDb();
  const auth = getAdminAuth();
  const bucket = getAdminStorage().bucket(BUCKET_NAME);
  const ist = getCurrentIstDateParts();

  const fsHostPort = (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080').split(':');
  const testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: fs.readFileSync('firestore.rules', 'utf8'),
      host: fsHostPort[0],
      port: Number(fsHostPort[1] || 8080),
    },
  });

  // Clean leftover data in C4 test companies
  for (const cid of ['C4_MAIN', 'C4_OTHER']) {
    for (const col of ['claims', 'advances', 'claim_payments', 'site_allowance_runs', 'audit_logs']) {
      const snap = await db.collection(`companies/${cid}/${col}`).get();
      for (const d of snap.docs) {
        if (col === 'claims') {
          const logs = await d.ref.collection('audit_logs').get();
          for (const l of logs.docs) await l.ref.delete();
          const revs = await d.ref.collection('revisions').get();
          for (const r of revs.docs) await r.ref.delete();
        }
        await d.ref.delete();
      }
    }
  }

  async function upsertUser(companyId, { employeeId, fullName, role, managerEmployeeId = null }) {
    const email = `u.${companyId.toLowerCase()}.${employeeId.toLowerCase()}@auth.atenhr.invalid`;
    let userRec;
    try {
      userRec = await auth.getUserByEmail(email);
    } catch {
      userRec = await auth.createUser({ email, password: 'PassWord#2026', displayName: fullName });
    }
    await auth.setCustomUserClaims(userRec.uid, { companyId, employeeId, role, authVersion: 1 });
    await db.doc(`companies/${companyId}/employees/${employeeId}`).set({
      id: employeeId,
      companyId,
      employeeId,
      authUid: userRec.uid,
      role,
      isManager: role === 'manager',
      fullName,
      department: 'Calibration',
      designation: 'Calibration Engineer',
      managerEmployeeId,
      status: 'Active',
      updatedAt: new Date().toISOString(),
    });
    const ct = await auth.createCustomToken(userRec.uid, { companyId, employeeId, role, authVersion: 1 });
    return {
      uid: userRec.uid,
      token: await exchangeCustomTokenForIdToken(ct),
    };
  }

  await db.doc('companies/C4_MAIN').set({
    companyId: 'C4_MAIN',
    companyCode: 'C4_MAIN',
    companyName: 'C4 Main Co',
    packageType: 'HRMS + Claims',
    claimsEnabled: true,
    status: 'Active',
  });
  await db.doc('companies/C4_OTHER').set({
    companyId: 'C4_OTHER',
    companyCode: 'C4_OTHER',
    companyName: 'C4 Other Co',
    packageType: 'HRMS + Claims',
    claimsEnabled: true,
    status: 'Active',
  });
  await db.doc('companies/C4_MAIN/claims_settings/config').set({
    ...claimsDefaults.buildDefaultClaimsSettings('C4_MAIN'),
    advanceSettlementMaxDays: 30,
    allowAdvanceWhenUnsettledExists: true,
  });

  const adminUser = await upsertUser('C4_MAIN', { employeeId: 'ADMIN', fullName: 'C4 Admin', role: 'admin' });
  const mgrUser = await upsertUser('C4_MAIN', { employeeId: 'M1', fullName: 'C4 Manager', role: 'manager' });
  const emp1 = await upsertUser('C4_MAIN', { employeeId: 'E1', fullName: 'Ravi Kumar', role: 'employee', managerEmployeeId: 'M1' });
  const emp2 = await upsertUser('C4_MAIN', { employeeId: 'E2', fullName: 'Priya S', role: 'employee', managerEmployeeId: 'M1' });
  const otherAdmin = await upsertUser('C4_OTHER', { employeeId: 'ADMIN', fullName: 'Other Admin', role: 'admin' });

  let adv1Id = '';
  let advShortfallId = '';

  await t.test('1. Advance issuance, 30-day max period, unsettled advance exception & role restrictions', async () => {
    // Non-admin blocked
    const empIssue = await callApi(advancesHandler, {
      token: emp1.token,
      body: { action: 'issue', employeeId: 'E1', customerName: 'Ansell', siteLocation: 'Erode', issuedAmount: 5000, issuedDate: ist.dateStr, settlementPeriodDays: 15 },
    });
    assert.equal(empIssue.statusCode, 403);

    const mgrIssue = await callApi(advancesHandler, {
      token: mgrUser.token,
      body: { action: 'issue', employeeId: 'E1', customerName: 'Ansell', siteLocation: 'Erode', issuedAmount: 5000, issuedDate: ist.dateStr, settlementPeriodDays: 15 },
    });
    assert.equal(mgrIssue.statusCode, 403);

    // > 30 days settlement period rejected (400)
    const over30 = await callApi(advancesHandler, {
      token: adminUser.token,
      body: { action: 'issue', employeeId: 'E1', customerName: 'Ansell', siteLocation: 'Erode', issuedAmount: 5000, issuedDate: ist.dateStr, settlementPeriodDays: 31 },
    });
    assert.equal(over30.statusCode, 400);

    // Valid issue ₹5,000 for 30 days
    const issueOk = await callApi(advancesHandler, {
      token: adminUser.token,
      body: { action: 'issue', employeeId: 'E1', customerName: 'Ansell', siteLocation: 'Erode', issuedAmount: 5000, issuedDate: ist.dateStr, settlementPeriodDays: 30 },
    });
    assert.equal(issueOk.statusCode, 200);
    adv1Id = issueOk.body.advance.id;
    assert.equal(issueOk.body.advance.outstandingBalance, 5000);
    assert.equal(issueOk.body.advance.settlementPeriodDays, 30);
    assert.equal(issueOk.body.advance.unsettledExceptionFlag, false);

    // Second advance without unsettledExceptionReason rejected (400)
    const noExc = await callApi(advancesHandler, {
      token: adminUser.token,
      body: { action: 'issue', employeeId: 'E1', customerName: 'TVS', siteLocation: 'Hosur', issuedAmount: 2000, issuedDate: ist.dateStr, settlementPeriodDays: 15 },
    });
    assert.equal(noExc.statusCode, 400);

    // Second advance WITH mandatory exception reason succeeds & sets unsettledExceptionFlag=true
    const withExc = await callApi(advancesHandler, {
      token: adminUser.token,
      body: {
        action: 'issue',
        employeeId: 'E1',
        customerName: 'TVS',
        siteLocation: 'Hosur',
        issuedAmount: 2000,
        issuedDate: ist.dateStr,
        settlementPeriodDays: 15,
        unsettledExceptionReason: 'Urgent concurrent Hosur breakdown audit',
      },
    });
    assert.equal(withExc.statusCode, 200);
    assert.equal(withExc.body.advance.unsettledExceptionFlag, true);
    assert.equal(withExc.body.advance.unsettledExceptionReason, 'Urgent concurrent Hosur breakdown audit');
    advShortfallId = withExc.body.advance.id;
  });

  await t.test('2. Multiple visits against one advance, surplus cash return (Cash/Bank/UPI), over-settlement blocked, ledger closure', async () => {
    const claimIdE1 = `C4_MAIN_E1_${ist.monthKey}`;
    const rec1 = makeFakeReceipt('C4_MAIN', 'E1', claimIdE1, 'E_BUS', 'bus.pdf');
    const rec2 = makeFakeReceipt('C4_MAIN', 'E1', claimIdE1, 'E_LOCAL', 'cab.pdf');
    await bucket.file(rec1.storagePath).save(Buffer.from('%PDF-1.4 r1'), { metadata: { contentType: 'application/pdf' } });
    await bucket.file(rec2.storagePath).save(Buffer.from('%PDF-1.4 r2'), { metadata: { contentType: 'application/pdf' } });

    // Submit claim containing 2 visits against adv1Id (₹1,800 Ansell + ₹1,200 Local cab = ₹3,000 total)
    const subRes = await callApi(submitHandler, {
      token: emp1.token,
      body: {
        action: 'submit',
        claimMonthKey: ist.monthKey,
        visits: [
          {
            id: 'V_ANSELL',
            customerName: 'Ansell',
            siteLocation: 'Erode',
            travelScope: 'Outstation',
            startDate: ist.dateStr,
            endDate: ist.dateStr,
            expenses: [
              { id: 'E_BUS', date: ist.dateStr, category: 'public_transport', travelScope: 'Outstation', description: 'Bus Erode', claimedAmount: 1500, paymentSource: 'advance', advanceId: adv1Id, receipts: [rec1] },
              { id: 'E_MEAL', date: ist.dateStr, category: 'meals', travelScope: 'Outstation', description: 'Site lunch', claimedAmount: 300, paymentSource: 'advance', advanceId: adv1Id, receipts: [] },
            ],
          },
          {
            id: 'V_LOCAL',
            customerName: 'Ansell Local',
            siteLocation: 'Tambaram',
            travelScope: 'Local',
            startDate: ist.dateStr,
            endDate: ist.dateStr,
            expenses: [
              { id: 'E_LOCAL', date: ist.dateStr, category: 'cab_taxi', travelScope: 'Local', description: 'Local travel cab', claimedAmount: 1200, paymentSource: 'personal', receipts: [rec2], excessJustification: 'Urgent equipment transport' },
            ],
          },
        ],
      },
    });
    assert.equal(subRes.statusCode, 200);

    // Adjust adv1Id against both advance & eligible local expenses (1500 + 300 + 1200 = 3000)
    const adjClaimRes = await callApi(advancesHandler, {
      token: adminUser.token,
      body: { action: 'adjust_claim', advanceId: adv1Id, claimId: claimIdE1, includeLocalExpenses: true },
    });
    assert.equal(adjClaimRes.statusCode, 200);
    assert.equal(adjClaimRes.body.advance.expensesAdjustedAmount, 3000);
    assert.equal(adjClaimRes.body.advance.outstandingBalance, 2000);
    assert.equal(adjClaimRes.body.advance.adjustments.length, 3);
    assert.equal(adjClaimRes.body.advance.settlementStatus, 'Partially Settled');

    // Duplicate adjustment of same claim expenses blocked (409)
    const dupAdj = await callApi(advancesHandler, {
      token: adminUser.token,
      body: { action: 'adjust_claim', advanceId: adv1Id, claimId: claimIdE1, includeLocalExpenses: true },
    });
    assert.equal(dupAdj.statusCode, 409);

    // Closing ledger with ₹2,000 remaining balance MUST fail (409)
    const earlyClose = await callApi(advancesHandler, {
      token: adminUser.token,
      body: { action: 'close_ledger', advanceId: adv1Id },
    });
    assert.equal(earlyClose.statusCode, 409);

    // Cash return exceeding remaining ₹2,000 balance (negative balance / over-settlement) rejected (400)
    const overRet = await callApi(advancesHandler, {
      token: adminUser.token,
      body: { action: 'record_cash_return', advanceId: adv1Id, amount: 2500, returnedDate: ist.dateStr, mode: 'Cash' },
    });
    assert.equal(overRet.statusCode, 400);

    // Record ₹1,200 Cash return + ₹800 UPI return -> outstanding = 0 -> Settled
    const ret1 = await callApi(advancesHandler, {
      token: adminUser.token,
      body: { action: 'record_cash_return', advanceId: adv1Id, amount: 1200, returnedDate: ist.dateStr, mode: 'Cash', remarks: 'Cash handed at office' },
    });
    assert.equal(ret1.statusCode, 200);
    assert.equal(ret1.body.advance.outstandingBalance, 800);

    const ret2 = await callApi(advancesHandler, {
      token: adminUser.token,
      body: { action: 'record_cash_return', advanceId: adv1Id, amount: 800, returnedDate: ist.dateStr, mode: 'UPI', referenceNo: 'UPI-889900' },
    });
    assert.equal(ret2.statusCode, 200);
    assert.equal(ret2.body.advance.outstandingBalance, 0);
    assert.equal(ret2.body.advance.cashReturnedAmount, 2000);
    assert.equal(ret2.body.advance.settlementStatus, 'Settled');

    // Close ledger cleanly
    const closeOk = await callApi(advancesHandler, {
      token: adminUser.token,
      body: { action: 'close_ledger', advanceId: adv1Id, remarks: 'Fully verified and closed' },
    });
    assert.equal(closeOk.statusCode, 200);
    assert.equal(closeOk.body.advance.settlementStatus, 'Closed');

    // Actions after Closed blocked (409)
    const afterClose = await callApi(advancesHandler, {
      token: adminUser.token,
      body: { action: 'close_ledger', advanceId: adv1Id },
    });
    assert.equal(afterClose.statusCode, 409);
  });

  await t.test('3. Expense shortfall reimbursement when expenses exceed advance (₹2,000 adv vs ₹2,750 expenses)', async () => {
    const manAdj = await callApi(advancesHandler, {
      token: adminUser.token,
      body: {
        action: 'adjust_manual',
        advanceId: advShortfallId,
        category: 'lodge_hotel',
        date: ist.dateStr,
        amount: 2750,
        description: '2-night urgent Hosur stay against TVS advance',
      },
    });
    assert.equal(manAdj.statusCode, 200);
    assert.equal(manAdj.body.advance.expensesAdjustedAmount, 2750);
    assert.equal(manAdj.body.advance.outstandingBalance, 0); // Never negative!
    assert.equal(manAdj.body.advance.shortfallDueAmount, 750);
    assert.equal(manAdj.body.advance.settlementStatus, 'Partially Settled');

    // Cannot close while ₹750 employee shortfall reimbursement remains unpaid
    const prematureClose = await callApi(advancesHandler, {
      token: adminUser.token,
      body: { action: 'close_ledger', advanceId: advShortfallId },
    });
    assert.equal(prematureClose.statusCode, 409);

    // Over-reimbursement (> ₹750) rejected (400)
    const overReimb = await callApi(advancesHandler, {
      token: adminUser.token,
      body: { action: 'reimburse_shortfall', advanceId: advShortfallId, amount: 900, reimbursedDate: ist.dateStr, mode: 'Bank Transfer', referenceNo: 'NEFT-1' },
    });
    assert.equal(overReimb.statusCode, 400);

    // Exact ₹750 reimbursement via Bank Transfer succeeds & moves status to Settled
    const reimbOk = await callApi(advancesHandler, {
      token: adminUser.token,
      body: { action: 'reimburse_shortfall', advanceId: advShortfallId, amount: 750, reimbursedDate: ist.dateStr, mode: 'Bank Transfer', referenceNo: 'NEFT-77123' },
    });
    assert.equal(reimbOk.statusCode, 200);
    assert.equal(reimbOk.body.advance.excessReimbursedAmount, 750);
    assert.equal(reimbOk.body.advance.shortfallDueAmount, 0);
    assert.equal(reimbOk.body.advance.settlementStatus, 'Settled');

    const closeShortfall = await callApi(advancesHandler, {
      token: adminUser.token,
      body: { action: 'close_ledger', advanceId: advShortfallId },
    });
    assert.equal(closeShortfall.statusCode, 200);
    assert.equal(closeShortfall.body.advance.settlementStatus, 'Closed');
  });

  await t.test('4. Two-part instalment payments, Partially Paid -> Paid transitions, overpayment & duplicate protection', async () => {
    const claimIdE2 = `C4_MAIN_E2_${ist.monthKey}`;
    const recE2 = makeFakeReceipt('C4_MAIN', 'E2', claimIdE2, 'E2_BUS', 'e2_bus.pdf');
    await bucket.file(recE2.storagePath).save(Buffer.from('%PDF-1.4 e2'), { metadata: { contentType: 'application/pdf' } });

    const subE2 = await callApi(submitHandler, {
      token: emp2.token,
      body: {
        action: 'submit',
        claimMonthKey: ist.monthKey,
        visits: [{
          id: 'V_E2', customerName: 'Hyundai', siteLocation: 'Sriperumbudur', travelScope: 'Local', startDate: ist.dateStr, endDate: ist.dateStr,
          expenses: [{ id: 'E2_BUS', date: ist.dateStr, category: 'cab_taxi', travelScope: 'Local', description: 'Site Cab', claimedAmount: 500, paymentSource: 'personal', receipts: [recE2] }],
        }],
      },
    });
    assert.equal(subE2.statusCode, 200);

    // Payment before Admin approval MUST be rejected (409)
    const earlyPay = await callApi(paymentsHandler, {
      token: adminUser.token,
      body: { claimId: claimIdE2, amountPaid: 500, paymentDate: ist.dateStr, paymentMode: 'Cash' },
    });
    assert.equal(earlyPay.statusCode, 409);

    // Manager approves -> Admin approves -> Awaiting Payment (₹500 payable)
    assert.equal(
      (await callApi(reviewHandler, { token: mgrUser.token, body: { claimId: claimIdE2, action: 'manager_approve' } })).statusCode,
      200
    );
    assert.equal(
      (await callApi(reviewHandler, { token: adminUser.token, body: { claimId: claimIdE2, action: 'admin_approve' } })).statusCode,
      200
    );

    // Overpayment > ₹500 rejected (400)
    const overPay = await callApi(paymentsHandler, {
      token: adminUser.token,
      body: { claimId: claimIdE2, amountPaid: 550, paymentDate: ist.dateStr, paymentMode: 'Bank Transfer', referenceNo: 'UTR-1' },
    });
    assert.equal(overPay.statusCode, 400);

    // Non-admin blocked from recording payment (403)
    const empPay = await callApi(paymentsHandler, {
      token: emp2.token,
      body: { claimId: claimIdE2, amountPaid: 500, paymentDate: ist.dateStr, paymentMode: 'Cash' },
    });
    assert.equal(empPay.statusCode, 403);

    // Cross-company admin blocked (404)
    const crossPay = await callApi(paymentsHandler, {
      token: otherAdmin.token,
      body: { claimId: claimIdE2, amountPaid: 500, paymentDate: ist.dateStr, paymentMode: 'Cash' },
    });
    assert.equal(crossPay.statusCode, 404);

    // Missing reference number on Bank Transfer / UPI rejected (400)
    const noRef = await callApi(paymentsHandler, {
      token: adminUser.token,
      body: { claimId: claimIdE2, amountPaid: 300, paymentDate: ist.dateStr, paymentMode: 'UPI' },
    });
    assert.equal(noRef.statusCode, 400);

    // Instalment #1: ₹300 via Bank Transfer -> Partially Paid (outstanding ₹200)
    const inst1 = await callApi(paymentsHandler, {
      token: adminUser.token,
      body: {
        claimId: claimIdE2,
        amountPaid: 300,
        paymentDate: ist.dateStr,
        paymentMode: 'Bank Transfer',
        referenceNo: 'NEFT-C4-101',
        remarks: 'First instalment',
        idempotencyKey: 'KEY-INST-1',
      },
    });
    assert.equal(inst1.statusCode, 200);
    assert.equal(inst1.body.claim.status, 'Partially Paid');
    assert.equal(inst1.body.claim.totalPaid, 300);
    assert.equal(inst1.body.claim.outstandingPayable, 200);
    assert.equal(inst1.body.payment.instalmentNumber, 1);

    // Duplicate referenceNo or duplicate idempotencyKey blocked (409)
    const dupRef = await callApi(paymentsHandler, {
      token: adminUser.token,
      body: {
        claimId: claimIdE2,
        amountPaid: 200,
        paymentDate: ist.dateStr,
        paymentMode: 'Bank Transfer',
        referenceNo: 'NEFT-C4-101',
      },
    });
    assert.equal(dupRef.statusCode, 409);

    const dupKey = await callApi(paymentsHandler, {
      token: adminUser.token,
      body: {
        claimId: claimIdE2,
        amountPaid: 200,
        paymentDate: ist.dateStr,
        paymentMode: 'UPI',
        referenceNo: 'UPI-NEW',
        idempotencyKey: 'KEY-INST-1',
      },
    });
    assert.equal(dupKey.statusCode, 409);

    // Concurrent final ₹200 payments race: strictly 1 wins (Paid) and 1 returns 409!
    const [racePayA, racePayB] = await Promise.all([
      callApi(paymentsHandler, {
        token: adminUser.token,
        body: { claimId: claimIdE2, amountPaid: 200, paymentDate: ist.dateStr, paymentMode: 'UPI', referenceNo: 'UPI-FINAL-A' },
      }),
      callApi(paymentsHandler, {
        token: adminUser.token,
        body: { claimId: claimIdE2, amountPaid: 200, paymentDate: ist.dateStr, paymentMode: 'UPI', referenceNo: 'UPI-FINAL-B' },
      }),
    ]);
    const payCodes = [racePayA.statusCode, racePayB.statusCode].sort();
    assert.deepEqual(payCodes, [200, 409]);

    const finalClaimSnap = await db.doc(`companies/C4_MAIN/claims/${claimIdE2}`).get();
    assert.equal(finalClaimSnap.data().status, 'Paid');
    assert.equal(finalClaimSnap.data().totalPaid, 500);
    assert.equal(finalClaimSnap.data().outstandingPayable, 0);

    // Audit trail captures all advance & payment transactions
    const companyAuditSnap = await db.collection('companies/C4_MAIN/audit_logs').get();
    const auditActions = companyAuditSnap.docs.map((d) => d.data().action);
    assert.ok(auditActions.includes('ADVANCE_ISSUED'));
    assert.ok(auditActions.includes('ADVANCE_CASH_RETURNED'));
    assert.ok(auditActions.includes('ADVANCE_SHORTFALL_REIMBURSED'));
    assert.ok(auditActions.includes('ADVANCE_LEDGER_CLOSED'));
    assert.ok(auditActions.includes('CLAIM_PARTIAL_PAYMENT_RECORDED'));
    assert.ok(auditActions.includes('CLAIM_PAID_FULL'));
  });

  await t.test('5. Direct Firestore client writes strictly denied on advances, claim_payments & site_allowance_runs', async () => {
    const adminCtx = testEnv.authenticatedContext(adminUser.uid, { companyId: 'C4_MAIN', employeeId: 'ADMIN', role: 'admin' });
    const empCtx = testEnv.authenticatedContext(emp1.uid, { companyId: 'C4_MAIN', employeeId: 'E1', role: 'employee' });

    await assertFails(
      setDoc(doc(adminCtx.firestore(), 'companies/C4_MAIN/advances/ADV_CLIENT_HACK'), { issuedAmount: 99999 })
    );
    await assertFails(
      setDoc(doc(adminCtx.firestore(), 'companies/C4_MAIN/claim_payments/PAY_CLIENT_HACK'), { amountPaid: 99999 })
    );
    await assertFails(
      setDoc(doc(adminCtx.firestore(), 'companies/C4_MAIN/site_allowance_runs/SA_CLIENT_HACK'), { generatedAmount: 99999 })
    );
    await assertFails(
      setDoc(doc(empCtx.firestore(), 'companies/C4_MAIN/advances/ADV_EMP_HACK'), { issuedAmount: 99999 })
    );
  });

  await testEnv.cleanup();
});
