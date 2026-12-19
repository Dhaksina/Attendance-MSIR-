import test from 'node:test';
import assert from 'node:assert/strict';
import { initializeApp as initAdminApp, getApps } from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import { getFirestore as getAdminDb } from 'firebase-admin/firestore';
import { getStorage as getAdminStorage } from 'firebase-admin/storage';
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
const claimsReports = jiti('../src/utils/claimsReports.ts');

function createMockRes() {
  return {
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

function makeVisit({
  visitId = 'V1',
  dateStr,
  customerName = 'Customer Alpha',
  travelScope = 'Outstation',
  expenses,
}) {
  return {
    id: visitId,
    customerName,
    siteLocation: 'Chennai Site',
    travelScope,
    startDate: dateStr,
    endDate: dateStr,
    expenses,
  };
}

function makeExpense({
  id,
  dateStr,
  category = 'meals',
  travelScope = 'Outstation',
  claimedAmount,
  paymentSource = 'personal',
  advanceId = '',
  receipts = [],
  stayCheckInDate = undefined,
  stayCheckOutDate = undefined,
}) {
  return {
    id,
    date: dateStr,
    category,
    travelScope,
    description: `${category} ${claimedAmount}`,
    claimedAmount,
    paymentSource,
    ...(advanceId ? { advanceId } : {}),
    ...(stayCheckInDate ? { stayCheckInDate } : {}),
    ...(stayCheckOutDate ? { stayCheckOutDate } : {}),
    receipts,
  };
}

test('Phase 1C Reconciliation Regression (Emulator): End-to-End Advance Lifecycle, Concurrency, Policy Rules & Report Parity', async (t) => {
  if (getApps().length === 0) {
    initAdminApp({ projectId: PROJECT_ID, storageBucket: BUCKET_NAME });
  }
  const db = getAdminDb();
  const auth = getAdminAuth();
  const bucket = getAdminStorage().bucket(BUCKET_NAME);
  const ist = getCurrentIstDateParts();
  const companyId = 'P1C_MAIN';

  // Clean isolated Phase 1C test company
  for (const col of ['claims', 'advances', 'claim_payments', 'site_allowance_runs', 'audit_logs']) {
    const snap = await db.collection(`companies/${companyId}/${col}`).get();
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

  async function saveReceipt(empId, claimId, expId) {
    const rec = makeFakeReceipt(companyId, empId, claimId, expId);
    await bucket.file(rec.storagePath).save(Buffer.from('%PDF-1.4 p1c'), {
      metadata: { contentType: 'application/pdf' },
    });
    return rec;
  }

  async function upsertUser({ employeeId, fullName, role, managerEmployeeId = null }) {
    const email = `p1c.${employeeId.toLowerCase()}@auth.atenhr.invalid`;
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
      fullName,
      designation: 'Engineer',
      department: 'Engineering',
      role,
      status: 'Active',
      managerEmployeeId,
      authUid: userRec.uid,
      authVersion: 1,
      joiningDate: '2025-01-01',
      updatedAt: new Date().toISOString(),
    });
    const customToken = await auth.createCustomToken(userRec.uid, { companyId, employeeId, role, authVersion: 1 });
    return exchangeCustomTokenForIdToken(customToken);
  }

  await db.doc(`companies/${companyId}`).set({
    companyId,
    companyCode: companyId,
    companyName: 'Phase 1C Recon Co',
    packageType: 'HRMS + Claims',
    claimsEnabled: true,
    status: 'Active',
  });
  await db.doc(`companies/${companyId}/claims_settings/config`).set({
    ...claimsDefaults.buildDefaultClaimsSettings(companyId),
    submissionDeadlineDay: 31,
    advanceSettlementMaxDays: 30,
    allowAdvanceWhenUnsettledExists: true,
    allowLateSubmissionsWithException: true,
  });

  const adminToken = await upsertUser({ employeeId: 'ADMIN', fullName: 'P1C Admin', role: 'admin' });
  const mgrToken = await upsertUser({ employeeId: 'EMP500', fullName: 'Manager Five', role: 'manager' });
  const emp1Token = await upsertUser({ employeeId: 'EMP501', fullName: 'Employee One', role: 'employee', managerEmployeeId: 'EMP500' });
  const emp2Token = await upsertUser({ employeeId: 'EMP502', fullName: 'Employee Two', role: 'employee', managerEmployeeId: 'EMP500' });
  const emp3Token = await upsertUser({ employeeId: 'EMP503', fullName: 'Employee Three', role: 'employee', managerEmployeeId: 'EMP500' });
  const emp4Token = await upsertUser({ employeeId: 'EMP504', fullName: 'Employee Four', role: 'employee', managerEmployeeId: 'EMP500' });

  await t.test('1. Auto-deduction at admin_approve & admin_partial_approve, plus duplicate adjust_claim & post-approval edits', async () => {
    const advRes = await callApi(advancesHandler, {
      token: adminToken,
      body: {
        action: 'issue',
        employeeId: 'EMP501',
        customerName: 'Ansell',
        siteLocation: 'Oragadam Plant',
        issuedAmount: 1000,
        issuedDate: ist.dateStr,
        settlementPeriodDays: 30,
      },
    });
    assert.equal(advRes.statusCode, 200, JSON.stringify(advRes.body));
    const advId = advRes.body.advance.id;

    const claimId = `${companyId}_EMP501_${ist.monthKey}`;
    const rec1 = await saveReceipt('EMP501', claimId, 'E1');

    // Submit mixed claim: ₹400 advance-funded + ₹250 personal
    const subRes = await callApi(submitHandler, {
      token: emp1Token,
      body: {
        action: 'submit',
        claimMonthKey: ist.monthKey,
        visits: [
          makeVisit({
            dateStr: ist.dateStr,
            expenses: [
              makeExpense({ id: 'E1', dateStr: ist.dateStr, category: 'cab_taxi', claimedAmount: 400, paymentSource: 'advance', advanceId: advId, receipts: [rec1] }),
              makeExpense({ id: 'E2', dateStr: ist.dateStr, category: 'meals', claimedAmount: 250, paymentSource: 'personal' }),
            ],
          }),
        ],
      },
    });
    assert.equal(subRes.statusCode, 200, JSON.stringify(subRes.body));
    assert.equal(subRes.body.claim.advanceClaimed, 400);
    assert.equal(subRes.body.claim.personalClaimed, 250);

    // Before approval, advance must still be untouched
    const advBeforeMgr = (await db.doc(`companies/${companyId}/advances/${advId}`).get()).data();
    assert.equal(advBeforeMgr.expensesAdjustedAmount, 0);
    assert.equal(advBeforeMgr.outstandingBalance, 1000);

    // Manager approves -> advance still NOT deducted yet (Option A)
    const mgrApprove = await callApi(reviewHandler, {
      token: mgrToken,
      body: { claimId, action: 'manager_approve', comments: 'Verified' },
    });
    assert.equal(mgrApprove.statusCode, 200, JSON.stringify(mgrApprove.body));
    const advAfterMgr = (await db.doc(`companies/${companyId}/advances/${advId}`).get()).data();
    assert.equal(advAfterMgr.expensesAdjustedAmount, 0);

    // Admin partially approves: reduces E1 from 400 -> 300, keeps E2 = 250
    const adminPartial = await callApi(reviewHandler, {
      token: adminToken,
      body: {
        claimId,
        action: 'admin_partial_approve',
        reductionReason: 'Bill capped at 300',
        expenseEdits: [{ expenseId: 'E1', approvedAmount: 300 }],
      },
    });
    assert.equal(adminPartial.statusCode, 200, JSON.stringify(adminPartial.body));
    const approvedClaim = adminPartial.body.claim;
    assert.equal(approvedClaim.status, 'Awaiting Payment');
    assert.equal(approvedClaim.grossApproved, 550);
    assert.equal(approvedClaim.advanceApproved, 300);
    assert.equal(approvedClaim.totalApproved, 250); // ₹300 advance settled, ₹250 personal cash payable
    assert.equal(approvedClaim.visits[0].expenses[0].settledViaAdvanceId, advId);

    const advAfterApprove = (await db.doc(`companies/${companyId}/advances/${advId}`).get()).data();
    assert.equal(advAfterApprove.expensesAdjustedAmount, 300);
    assert.equal(advAfterApprove.outstandingBalance, 700);
    assert.equal(advAfterApprove.settlementStatus, 'Partially Settled');
    assert.equal(advAfterApprove.adjustments.length, 1);
    assert.equal(advAfterApprove.adjustments[0].amount, 300);

    // Duplicate adjust_claim on already auto-settled advance expense must be blocked with 409
    const dupAdjust = await callApi(advancesHandler, {
      token: adminToken,
      body: { action: 'adjust_claim', advanceId: advId, claimId },
    });
    assert.equal(dupAdjust.statusCode, 409);

    // Post-approval downward edit: 300 -> 200
    const editDown = await callApi(reviewHandler, {
      token: adminToken,
      body: {
        claimId,
        action: 'admin_edit',
        reductionReason: 'Corrected to 200',
        expenseEdits: [{ expenseId: 'E1', approvedAmount: 200 }],
      },
    });
    assert.equal(editDown.statusCode, 200, JSON.stringify(editDown.body));
    assert.equal(editDown.body.claim.totalApproved, 250);
    assert.equal(editDown.body.claim.advanceApproved, 200);
    const advAfterDown = (await db.doc(`companies/${companyId}/advances/${advId}`).get()).data();
    assert.equal(advAfterDown.expensesAdjustedAmount, 200);
    assert.equal(advAfterDown.outstandingBalance, 800);

    // Post-approval ₹0 edit removes advance settlement & clears settledViaAdvanceId
    const editZero = await callApi(reviewHandler, {
      token: adminToken,
      body: {
        claimId,
        action: 'admin_edit',
        reductionReason: 'Disallowed advance bill',
        expenseEdits: [{ expenseId: 'E1', approvedAmount: 0 }],
      },
    });
    assert.equal(editZero.statusCode, 200, JSON.stringify(editZero.body));
    assert.equal(editZero.body.claim.visits[0].expenses[0].settledViaAdvanceId, undefined);
    const advAfterZero = (await db.doc(`companies/${companyId}/advances/${advId}`).get()).data();
    assert.equal(advAfterZero.expensesAdjustedAmount, 0);
    assert.equal(advAfterZero.outstandingBalance, 1000);
    assert.equal(advAfterZero.settlementStatus, 'Active');
  });

  await t.test('2. Pre-approval adjust_claim reversed on Return, Resubmit reconciliation (flip/siteAllowance), & Reject', async () => {
    const advRes = await callApi(advancesHandler, {
      token: adminToken,
      body: {
        action: 'issue',
        employeeId: 'EMP502',
        customerName: 'TVS',
        siteLocation: 'Hosur Bay',
        issuedAmount: 500,
        issuedDate: ist.dateStr,
        settlementPeriodDays: 30,
      },
    });
    assert.equal(advRes.statusCode, 200);
    const advId = advRes.body.advance.id;
    const claimId = `${companyId}_EMP502_${ist.monthKey}`;
    const rec11 = await saveReceipt('EMP502', claimId, 'E11');

    const subRes = await callApi(submitHandler, {
      token: emp2Token,
      body: {
        action: 'submit',
        claimMonthKey: ist.monthKey,
        visits: [
          makeVisit({
            dateStr: ist.dateStr,
            expenses: [
              makeExpense({ id: 'E10', dateStr: ist.dateStr, category: 'meals', claimedAmount: 300, paymentSource: 'advance', advanceId: advId }),
              makeExpense({ id: 'E11', dateStr: ist.dateStr, category: 'parking', claimedAmount: 200, paymentSource: 'advance', advanceId: advId, receipts: [rec11] }),
            ],
          }),
        ],
      },
    });
    assert.equal(subRes.statusCode, 200, JSON.stringify(subRes.body));

    // Pre-approval adjust_claim settles advance fully -> settlementStatus = 'Settled' (500/500)
    const preAdjust = await callApi(advancesHandler, {
      token: adminToken,
      body: { action: 'adjust_claim', advanceId: advId, claimId },
    });
    assert.equal(preAdjust.statusCode, 200, JSON.stringify(preAdjust.body));
    let advDoc = (await db.doc(`companies/${companyId}/advances/${advId}`).get()).data();
    assert.equal(advDoc.expensesAdjustedAmount, 500);
    assert.equal(advDoc.outstandingBalance, 0);
    assert.equal(advDoc.settlementStatus, 'Settled');

    // Attach ₹50 siteAllowance on claim directly to verify submit/resubmit preserves siteAllowance!
    await db.doc(`companies/${companyId}/claims/${claimId}`).update({
      siteAllowance: {
        id: `SA_${claimId}`,
        claimMonth: ist.monthKey,
        eligiblePresentDays: 1,
        eligibleDates: [ist.dateStr],
        excludedHalfDaysCount: 0,
        dailyRate: 50,
        generatedAmount: 50,
        approvedAmount: 50,
        status: 'Approved',
        generatedAt: new Date().toISOString(),
      },
    });

    // Manager returns claim -> must reverse advance settlement back to Active (₹500 outstanding) & clear settledViaAdvanceId
    const mgrReturn = await callApi(reviewHandler, {
      token: mgrToken,
      body: { claimId, action: 'manager_return', comments: 'Please split E10' },
    });
    assert.equal(mgrReturn.statusCode, 200, JSON.stringify(mgrReturn.body));
    assert.equal(mgrReturn.body.claim.status, 'Returned');
    assert.equal(mgrReturn.body.claim.visits[0].expenses[0].settledViaAdvanceId, undefined);
    advDoc = (await db.doc(`companies/${companyId}/advances/${advId}`).get()).data();
    assert.equal(advDoc.expensesAdjustedAmount, 0);
    assert.equal(advDoc.outstandingBalance, 500);
    assert.equal(advDoc.settlementStatus, 'Active');

    // adjust_claim against a Returned claim must be blocked with 409
    const adjReturned = await callApi(advancesHandler, {
      token: adminToken,
      body: { action: 'adjust_claim', advanceId: advId, claimId },
    });
    assert.equal(adjReturned.statusCode, 409);

    // Employee resubmits while linked advance is Active: flips E10 -> personal (₹120) and keeps E11 as advance (₹200)
    const resubRes = await callApi(submitHandler, {
      token: emp2Token,
      body: {
        action: 'resubmit',
        claimMonthKey: ist.monthKey,
        visits: [
          makeVisit({
            dateStr: ist.dateStr,
            expenses: [
              makeExpense({ id: 'E10', dateStr: ist.dateStr, category: 'meals', claimedAmount: 120, paymentSource: 'personal' }),
              makeExpense({ id: 'E11', dateStr: ist.dateStr, category: 'parking', claimedAmount: 200, paymentSource: 'advance', advanceId: advId, receipts: [rec11] }),
            ],
          }),
        ],
      },
    });
    assert.equal(resubRes.statusCode, 200, JSON.stringify(resubRes.body));
    // siteAllowance ₹50 must be preserved inside totalClaimed (120 + 200 + 50 = 370) and personalClaimed (120 + 50 = 170)!
    assert.equal(resubRes.body.claim.siteAllowance?.approvedAmount, 50);
    assert.equal(resubRes.body.claim.personalClaimed, 170);
    assert.equal(resubRes.body.claim.advanceClaimed, 200);
    assert.equal(resubRes.body.claim.totalClaimed, 370);

    // Manager approves -> Admin approves -> E11 (₹200) auto-adjusted
    await callApi(reviewHandler, { token: mgrToken, body: { claimId, action: 'manager_approve', comments: 'OK' } });
    const admApprove = await callApi(reviewHandler, { token: adminToken, body: { claimId, action: 'admin_approve' } });
    assert.equal(admApprove.statusCode, 200, JSON.stringify(admApprove.body));
    assert.equal(admApprove.body.claim.grossApproved, 370);
    assert.equal(admApprove.body.claim.totalApproved, 170); // ₹120 personal + ₹50 siteAllowance
    advDoc = (await db.doc(`companies/${companyId}/advances/${advId}`).get()).data();
    assert.equal(advDoc.expensesAdjustedAmount, 200);
    assert.equal(advDoc.outstandingBalance, 300);

    // Admin rejects claim -> reverses the ₹200 back to 0 adjusted / 500 outstanding
    const admReject = await callApi(reviewHandler, {
      token: adminToken,
      body: { claimId, action: 'admin_reject', comments: 'Duplicate site visit' },
    });
    assert.equal(admReject.statusCode, 200, JSON.stringify(admReject.body));
    assert.equal(admReject.body.claim.status, 'Rejected');
    advDoc = (await db.doc(`companies/${companyId}/advances/${advId}`).get()).data();
    assert.equal(advDoc.expensesAdjustedAmount, 0);
    assert.equal(advDoc.outstandingBalance, 500);
    assert.equal(advDoc.settlementStatus, 'Active');
  });

  await t.test('3. Policy 2 Fail-Closed Shortfall Recovery Restriction & Idempotency Keys', async () => {
    const advRes = await callApi(advancesHandler, {
      token: adminToken,
      body: {
        action: 'issue',
        employeeId: 'EMP503',
        customerName: 'Ashok Leyland',
        siteLocation: 'Ennore Bay',
        issuedAmount: 1000,
        issuedDate: ist.dateStr,
        settlementPeriodDays: 30,
      },
    });
    assert.equal(advRes.statusCode, 200);
    const advId = advRes.body.advance.id;
    const claimId = `${companyId}_EMP503_${ist.monthKey}`;
    const rec20 = await saveReceipt('EMP503', claimId, 'E20');

    // Submit ₹1,400 advance-funded claim
    const subRes = await callApi(submitHandler, {
      token: emp3Token,
      body: {
        action: 'submit',
        claimMonthKey: ist.monthKey,
        visits: [
          makeVisit({
            dateStr: ist.dateStr,
            expenses: [
              makeExpense({
                id: 'E20',
                dateStr: ist.dateStr,
                category: 'lodge_hotel',
                claimedAmount: 1400,
                paymentSource: 'advance',
                advanceId: advId,
                stayCheckInDate: ist.dateStr,
                stayCheckOutDate: ist.dateStr,
                receipts: [rec20],
              }),
            ],
          }),
        ],
      },
    });
    assert.equal(subRes.statusCode, 200, JSON.stringify(subRes.body));

    // Zero manual adjustment rejected (400)
    const manReq = { action: 'adjust_manual', advanceId: advId, amount: 0 };
    assert.equal((await callApi(advancesHandler, { token: adminToken, body: manReq })).statusCode, 400);

    // Approve claim -> advance gets ₹1,400 adjusted -> shortfallDueAmount = ₹400
    await callApi(reviewHandler, { token: mgrToken, body: { claimId, action: 'manager_approve', comments: 'OK' } });
    const appRes = await callApi(reviewHandler, { token: adminToken, body: { claimId, action: 'admin_approve' } });
    assert.equal(appRes.statusCode, 200, JSON.stringify(appRes.body));
    assert.equal(appRes.body.claim.totalApproved, 0);

    let advDoc = (await db.doc(`companies/${companyId}/advances/${advId}`).get()).data();
    assert.equal(advDoc.expensesAdjustedAmount, 1400);
    assert.equal(advDoc.outstandingBalance, 0);
    assert.equal(advDoc.shortfallDueAmount, 400);
    assert.equal(advDoc.excessReimbursedAmount, 0);

    // Reimburse ₹300 of the ₹400 shortfall with an idempotencyKey
    const sfKey = 'SF-REQ-001';
    const sf1 = await callApi(advancesHandler, {
      token: adminToken,
      body: {
        action: 'reimburse_shortfall',
        advanceId: advId,
        amount: 300,
        mode: 'UPI',
        referenceNo: 'UTR-SF-1',
        reimbursedDate: ist.dateStr,
        idempotencyKey: sfKey,
      },
    });
    assert.equal(sf1.statusCode, 200, JSON.stringify(sf1.body));
    assert.equal(sf1.body.advance.excessReimbursedAmount, 300);
    assert.equal(sf1.body.advance.shortfallDueAmount, 100);

    // Replay same idempotencyKey -> blocked with 409 Conflict without paying another ₹300
    const sfReplay = await callApi(advancesHandler, {
      token: adminToken,
      body: {
        action: 'reimburse_shortfall',
        advanceId: advId,
        amount: 300,
        mode: 'UPI',
        referenceNo: 'UTR-SF-1',
        reimbursedDate: ist.dateStr,
        idempotencyKey: sfKey,
      },
    });
    assert.equal(sfReplay.statusCode, 409);
    const advAfterSfReplay = (await db.doc(`companies/${companyId}/advances/${advId}`).get()).data();
    assert.equal(advAfterSfReplay.excessReimbursedAmount, 300);

    // Policy 2: Trying to admin_reject or admin_return when ₹300 excessReimbursedAmount has already been paid must fail with 409!
    const rejectBlocked = await callApi(reviewHandler, {
      token: adminToken,
      body: { claimId, action: 'admin_reject', comments: 'Reverse after shortfall paid' },
    });
    assert.equal(rejectBlocked.statusCode, 409);

    const returnBlocked = await callApi(reviewHandler, {
      token: adminToken,
      body: { claimId, action: 'admin_return', comments: 'Return after shortfall paid' },
    });
    assert.equal(returnBlocked.statusCode, 409);

    // Editing downward to ₹1,200 (would leave over-advance 200 < 300 paid) must also fail with 409!
    const editBlocked = await callApi(reviewHandler, {
      token: adminToken,
      body: {
        claimId,
        action: 'admin_edit',
        reductionReason: 'Too low',
        expenseEdits: [{ expenseId: 'E20', approvedAmount: 1200 }],
      },
    });
    assert.equal(editBlocked.statusCode, 409);

    // Editing downward to ₹1,350 (over-advance ₹350 >= ₹300 paid) MUST succeed and adjust shortfallDueAmount -> ₹50!
    const editOk = await callApi(reviewHandler, {
      token: adminToken,
      body: {
        claimId,
        action: 'admin_edit',
        reductionReason: 'Minor bill correction',
        expenseEdits: [{ expenseId: 'E20', approvedAmount: 1350 }],
      },
    });
    assert.equal(editOk.statusCode, 200, JSON.stringify(editOk.body));
    advDoc = (await db.doc(`companies/${companyId}/advances/${advId}`).get()).data();
    assert.equal(advDoc.expensesAdjustedAmount, 1350);
    assert.equal(advDoc.shortfallDueAmount, 50);
  });

  await t.test('4. Policy 3 (Settled/Closed blocks, Multi-claim on 1 Advance, Close Ledger guard, Payments & Report/XLSX Parity)', async () => {
    const advRes = await callApi(advancesHandler, {
      token: adminToken,
      body: {
        action: 'issue',
        employeeId: 'EMP504',
        customerName: 'Hyundai',
        siteLocation: 'Sriperumbudur Hub',
        issuedAmount: 1000,
        issuedDate: ist.dateStr,
        settlementPeriodDays: 30,
      },
    });
    assert.equal(advRes.statusCode, 200);
    const advId = advRes.body.advance.id;

    // Throwaway advance for idempotency & Settled/Closed tests
    const advTmpRes = await callApi(advancesHandler, {
      token: adminToken,
      body: {
        action: 'issue',
        employeeId: 'EMP504',
        customerName: 'Hyundai Tmp',
        siteLocation: 'Temp Idempotency Site',
        issuedAmount: 400,
        issuedDate: ist.dateStr,
        settlementPeriodDays: 30,
        unsettledExceptionReason: 'Multi-site',
      },
    });
    const advTmpId = advTmpRes.body.advance.id;

    const manRes1 = await callApi(advancesHandler, {
      token: adminToken,
      body: { action: 'adjust_manual', advanceId: advTmpId, category: 'cab_taxi', date: ist.dateStr, amount: 150, description: 'Manual taxi', requestId: 'MAN-IDEMP-1' },
    });
    const manRes2 = await callApi(advancesHandler, {
      token: adminToken,
      body: { action: 'adjust_manual', advanceId: advTmpId, category: 'cab_taxi', date: ist.dateStr, amount: 150, description: 'Manual taxi', requestId: 'MAN-IDEMP-1' },
    });
    assert.equal(manRes1.statusCode, 200, JSON.stringify(manRes1.body));
    assert.equal(manRes2.statusCode, 409);
    const advAfterManDup = (await db.doc(`companies/${companyId}/advances/${advTmpId}`).get()).data();
    assert.equal(advAfterManDup.expensesAdjustedAmount, 150);

    const crRes1 = await callApi(advancesHandler, {
      token: adminToken,
      body: { action: 'record_cash_return', advanceId: advTmpId, amount: 250, mode: 'UPI', referenceNo: 'CR-1', returnedDate: ist.dateStr, idempotencyKey: 'CR-IDEMP-1' },
    });
    const crRes2 = await callApi(advancesHandler, {
      token: adminToken,
      body: { action: 'record_cash_return', advanceId: advTmpId, amount: 250, mode: 'UPI', referenceNo: 'CR-1', returnedDate: ist.dateStr, idempotencyKey: 'CR-IDEMP-1' },
    });
    assert.equal(crRes1.statusCode, 200, JSON.stringify(crRes1.body));
    assert.equal(crRes2.statusCode, 409);
    const advAfterCrDup = (await db.doc(`companies/${companyId}/advances/${advTmpId}`).get()).data();
    assert.equal(advAfterCrDup.cashReturnedAmount, 250);
    assert.equal(advAfterCrDup.outstandingBalance, 0);
    assert.equal(advAfterCrDup.settlementStatus, 'Settled');

    // New claim pointing at 'Settled' advTmpId must be rejected with 400 (Policy 3)
    const settledClaimAttempt = await callApi(submitHandler, {
      token: emp4Token,
      body: {
        action: 'submit',
        claimMonthKey: ist.monthKey,
        visits: [
          makeVisit({
            dateStr: ist.dateStr,
            expenses: [makeExpense({ id: 'EX_BLK', dateStr: ist.dateStr, category: 'meals', claimedAmount: 100, paymentSource: 'advance', advanceId: advTmpId })],
          }),
        ],
      },
    });
    assert.equal(settledClaimAttempt.statusCode, 400);

    // Close advTmpId
    const closeTmp = await callApi(advancesHandler, { token: adminToken, body: { action: 'close_ledger', advanceId: advTmpId } });
    assert.equal(closeTmp.statusCode, 200);
    assert.equal(closeTmp.body.advance.settlementStatus, 'Closed');

    // New claim against Closed advance must also be rejected with 400
    const closedClaimAttempt = await callApi(submitHandler, {
      token: emp4Token,
      body: {
        action: 'submit',
        claimMonthKey: ist.monthKey,
        visits: [
          makeVisit({
            dateStr: ist.dateStr,
            expenses: [makeExpense({ id: 'EX_BLK2', dateStr: ist.dateStr, category: 'meals', claimedAmount: 100, paymentSource: 'advance', advanceId: advTmpId })],
          }),
        ],
      },
    });
    assert.equal(closedClaimAttempt.statusCode, 400);

    // Two concurrent monthly claims linking BEFORE advId (₹1,000) is Settled!
    const [yy, mm] = ist.monthKey.split('-').map(Number);
    const prevDate = mm === 1 ? `${yy - 1}-12-10` : `${yy}-${String(mm - 1).padStart(2, '0')}-10`;
    const prevMonth = prevDate.slice(0, 7);
    await db.doc(`companies/${companyId}/claims_settings/config`).update({
      lateSubmissionExceptions: [
        {
          id: 'EXC_EMP504_PREV',
          employeeId: 'EMP504',
          claimMonth: prevMonth,
          extendedUntilDate: ist.dateStr,
          reason: 'Seeded late exception',
          grantedBy: 'ADMIN',
          grantedAt: new Date().toISOString(),
        },
      ],
    });

    const claimAId = `${companyId}_EMP504_${prevMonth}`;
    const recEA1 = await saveReceipt('EMP504', claimAId, 'EA1');
    const recEA2 = await saveReceipt('EMP504', claimAId, 'EA2');
    const claimARes = await callApi(submitHandler, {
      token: emp4Token,
      body: {
        action: 'submit',
        claimMonthKey: prevMonth,
        visits: [
          makeVisit({
            dateStr: prevDate,
            expenses: [
              { ...makeExpense({ id: 'EA1', dateStr: prevDate, category: 'meals', claimedAmount: 600, paymentSource: 'advance', advanceId: advId, receipts: [recEA1] }), excessJustification: 'Late evening team site dinner' },
              { ...makeExpense({ id: 'EA2', dateStr: prevDate, category: 'meals', claimedAmount: 200, paymentSource: 'personal', receipts: [recEA2] }), excessJustification: 'Combined daily meal cap exceeded due to overtime' },
            ],
          }),
        ],
      },
    });
    assert.equal(claimARes.statusCode, 200, JSON.stringify(claimARes.body));

    const claimBId = `${companyId}_EMP504_${ist.monthKey}`;
    const recEB1 = await saveReceipt('EMP504', claimBId, 'EB1');
    const claimBRes = await callApi(submitHandler, {
      token: emp4Token,
      body: {
        action: 'submit',
        claimMonthKey: ist.monthKey,
        visits: [
          makeVisit({
            dateStr: ist.dateStr,
            expenses: [
              { ...makeExpense({ id: 'EB1', dateStr: ist.dateStr, category: 'meals', claimedAmount: 600, paymentSource: 'advance', advanceId: advId, receipts: [recEB1] }), excessJustification: 'Extended client commissioning stay dinner' },
            ],
          }),
        ],
      },
    });
    assert.equal(claimBRes.statusCode, 200, JSON.stringify(claimBRes.body));

    // Close ledger while Claim A and B still point unadjusted to advId must be blocked with 409!
    await callApi(advancesHandler, {
      token: adminToken,
      body: { action: 'adjust_manual', advanceId: advId, category: 'meals', date: ist.dateStr, amount: 1000, description: 'Force 0 bal check' },
    }).then(async (r) => {
      assert.equal(r.statusCode, 200);
      const closeBlocked = await callApi(advancesHandler, {
        token: adminToken,
        body: { action: 'close_ledger', advanceId: advId },
      });
      assert.equal(closeBlocked.statusCode, 409);
      await db.doc(`companies/${companyId}/advances/${advId}`).update({
        adjustments: [],
        expensesAdjustedAmount: 0,
        outstandingBalance: 1000,
        shortfallDueAmount: 0,
        settlementStatus: 'Active',
      });
    });

    // Manager approves both A and B, Admin approves A -> ₹600 adjusted, ₹400 remaining, Claim A cash payable = ₹200
    await callApi(reviewHandler, { token: mgrToken, body: { claimId: claimAId, action: 'manager_approve', comments: 'OK' } });
    await callApi(reviewHandler, { token: mgrToken, body: { claimId: claimBId, action: 'manager_approve', comments: 'OK' } });

    const appA = await callApi(reviewHandler, { token: adminToken, body: { claimId: claimAId, action: 'admin_approve' } });
    assert.equal(appA.statusCode, 200, JSON.stringify(appA.body));
    assert.equal(appA.body.claim.totalApproved, 200);

    // Partial instalment payment ₹100 + ₹100 for Claim A personal expenses
    const pay1 = await callApi(paymentsHandler, {
      token: adminToken,
      body: { claimId: claimAId, amountPaid: 100, paymentDate: ist.dateStr, paymentMode: 'UPI', referenceNo: 'PAY1' },
    });
    assert.equal(pay1.statusCode, 200, JSON.stringify(pay1.body));
    assert.equal(pay1.body.claim.status, 'Partially Paid');
    assert.equal(pay1.body.claim.outstandingPayable, 100);

    const pay2 = await callApi(paymentsHandler, {
      token: adminToken,
      body: { claimId: claimAId, amountPaid: 100, paymentDate: ist.dateStr, paymentMode: 'UPI', referenceNo: 'PAY2' },
    });
    assert.equal(pay2.statusCode, 200, JSON.stringify(pay2.body));
    assert.equal(pay2.body.claim.status, 'Paid');
    assert.equal(pay2.body.claim.outstandingPayable, 0);

    // Approve Claim B (already linked to advId before settled; total adjusted = 600+600 = 1200 on 1000 advance => shortfallDue = 200)
    const appB = await callApi(reviewHandler, { token: adminToken, body: { claimId: claimBId, action: 'admin_approve' } });
    assert.equal(appB.statusCode, 200, JSON.stringify(appB.body));
    assert.equal(appB.body.claim.totalApproved, 0);
    const advAfterB = (await db.doc(`companies/${companyId}/advances/${advId}`).get()).data();
    assert.equal(advAfterB.expensesAdjustedAmount, 1200);
    assert.equal(advAfterB.outstandingBalance, 0);
    assert.equal(advAfterB.shortfallDueAmount, 200);
    assert.equal(advAfterB.settlementStatus, 'Partially Settled');

    // Verify Reports & Dashboard KPI Parity against EMP504 data
    const clmSnap = await db.collection(`companies/${companyId}/claims`).where('employeeId', '==', 'EMP504').get();
    const advSnap = await db.collection(`companies/${companyId}/advances`).where('employeeId', '==', 'EMP504').get();
    const paySnap = await db.collection(`companies/${companyId}/claim_payments`).where('employeeId', '==', 'EMP504').get();

    const scoped = claimsReports.scopeClaimsDataByRole({
      portalMode: 'admin',
      currentEmpId: 'ADMIN',
      assignedEmployeeIds: new Set(),
      claims: clmSnap.docs.map((d) => d.data()),
      advances: advSnap.docs.map((d) => d.data()),
      payments: paySnap.docs.map((d) => d.data()),
      siteAllowanceRuns: [],
    });
    const kpis = claimsReports.computeClaimsDashboardKpis(scoped);
    assert.equal(kpis.advanceShortfallTotal, 200);
    assert.equal(kpis.paidAmount, 200);
    assert.equal(kpis.outstandingPaymentAmount, 0);

    const valOf = (cell) => (cell && typeof cell === 'object' && 'value' in cell ? cell.value : cell);

    // Report 3: category_wise_expense must reflect settledViaAdvanceId in Advance Used column (₹1200) and personal in Personal Funds (₹200)
    const rep3 = claimsReports.buildClaimsReportSheets({
      reportType: 'category_wise_expense',
      data: scoped,
      companyName: 'Phase 1C Recon Co',
      portalMode: 'admin',
      filters: claimsReports.DEFAULT_CLAIMS_FILTERS,
    });
    const rep3Headers = rep3.sheets[0].rows.find(
      (r) => Array.isArray(r) && r.some((c) => String(valOf(c) || '') === 'Expense Category')
    );
    assert.ok(rep3Headers, 'Header row expected in Category-wise report');
    const mealsRow = rep3.sheets[0].rows.find((r) => String(valOf(r[0]) || '') === 'meals');
    assert.ok(mealsRow, `Meals row expected in Category-wise report`);
    const cashColIdx = rep3Headers.findIndex((h) => String(valOf(h)).includes('Personal Funds'));
    const advColIdx = rep3Headers.findIndex((h) => String(valOf(h)).includes('Advance Used'));
    assert.ok(cashColIdx >= 0 && advColIdx >= 0);
    assert.equal(valOf(mealsRow[cashColIdx]), 200);
    assert.equal(valOf(mealsRow[advColIdx]), 1200);

    // Report 7: month_wise_advance_ledger includes Shortfall Due (INR) column
    const rep7 = claimsReports.buildClaimsReportSheets({
      reportType: 'month_wise_advance_ledger',
      data: scoped,
      companyName: 'Phase 1C Recon Co',
      portalMode: 'admin',
      filters: claimsReports.DEFAULT_CLAIMS_FILTERS,
    });
    const rep7Headers = rep7.sheets[0].rows.find(
      (r) => Array.isArray(r) && r.some((c) => String(valOf(c) || '') === 'Shortfall Due (INR)')
    );
    assert.ok(rep7Headers, 'Shortfall Due (INR) header expected in Month-wise Advance Ledger');
    const sfIdx = rep7Headers.findIndex((h) => String(valOf(h)) === 'Shortfall Due (INR)');
    const totalRow7 = rep7.sheets[0].rows[rep7.sheets[0].rows.length - 1];
    assert.equal(valOf(totalRow7[sfIdx]), 200);

    const { filename: xlsxName, bytes: xlsxBytes } = claimsReports.generateClaimsReportXlsxBytes({
      reportType: 'month_wise_advance_ledger',
      data: scoped,
      companyName: 'Phase 1C Recon Co',
      portalMode: 'admin',
      filters: claimsReports.DEFAULT_CLAIMS_FILTERS,
    });
    assert.ok(xlsxName.endsWith('.xlsx'));
    assert.ok(xlsxBytes instanceof Uint8Array && xlsxBytes.length > 200);
    assert.equal(xlsxBytes[0], 0x50);
    assert.equal(xlsxBytes[1], 0x4b);
  });

  await t.test('5. Concurrency Race Safety: simultaneous adjust_claim vs admin_approve + admin_reject rollback', async () => {
    const advRes = await callApi(advancesHandler, {
      token: adminToken,
      body: {
        action: 'issue',
        employeeId: 'EMP501',
        customerName: 'Race Co',
        siteLocation: 'Race Test Site',
        issuedAmount: 900,
        issuedDate: ist.dateStr,
        settlementPeriodDays: 30,
        unsettledExceptionReason: 'Concurrency check',
      },
    });
    assert.equal(advRes.statusCode, 200);
    const advId = advRes.body.advance.id;
    const altMonth = '2026-01';
    const altDate = '2026-01-15';
    await db.doc(`companies/${companyId}/claims_settings/config`).update({
      lateSubmissionExceptions: [
        {
          id: 'EXC_EMP501_ALT',
          employeeId: 'EMP501',
          claimMonth: altMonth,
          extendedUntilDate: ist.dateStr,
          reason: 'Concurrency alt month',
          grantedBy: 'ADMIN',
          grantedAt: new Date().toISOString(),
        },
      ],
    });

    const claimId = `${companyId}_EMP501_${altMonth}`;
    const recER1 = await saveReceipt('EMP501', claimId, 'ER1');
    const sub = await callApi(submitHandler, {
      token: emp1Token,
      body: {
        action: 'submit',
        claimMonthKey: altMonth,
        visits: [
          makeVisit({
            dateStr: altDate,
            expenses: [makeExpense({ id: 'ER1', dateStr: altDate, category: 'meals', claimedAmount: 450, paymentSource: 'advance', advanceId: advId, receipts: [recER1] })],
          }),
        ],
      },
    });
    assert.equal(sub.statusCode, 200, JSON.stringify(sub.body));
    await callApi(reviewHandler, { token: mgrToken, body: { claimId, action: 'manager_approve', comments: 'OK' } });

    // Race pre-approval adjust_claim against admin_approve simultaneously
    const [rAdj, rApp] = await Promise.all([
      callApi(advancesHandler, { token: adminToken, body: { action: 'adjust_claim', advanceId: advId, claimId } }),
      callApi(reviewHandler, { token: adminToken, body: { claimId, action: 'admin_approve' } }),
    ]);
    assert.ok([rAdj.statusCode, rApp.statusCode].includes(200), `Expected at least one 200, got ${rAdj.statusCode} & ${rApp.statusCode}`);

    const advFinal = (await db.doc(`companies/${companyId}/advances/${advId}`).get()).data();
    // Regardless of transaction order, ER1 must be adjusted AT MOST ONCE (₹450, never ₹900)
    assert.equal(advFinal.expensesAdjustedAmount, 450);
    assert.equal(advFinal.outstandingBalance, 450);
    assert.equal(advFinal.adjustments.filter((a) => a.claimId === claimId).length, 1);

    // Reject reverses cleanly
    const rej = await callApi(reviewHandler, {
      token: adminToken,
      body: { claimId, action: 'admin_reject', comments: 'Rollback race test' },
    });
    assert.equal(rej.statusCode, 200, JSON.stringify(rej.body));
    const advPostRej = (await db.doc(`companies/${companyId}/advances/${advId}`).get()).data();
    assert.equal(advPostRej.expensesAdjustedAmount, 0);
    assert.equal(advPostRej.outstandingBalance, 900);
  });
});
