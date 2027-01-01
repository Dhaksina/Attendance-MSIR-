import test from 'node:test';
import assert from 'node:assert/strict';
import { initializeApp as initAdminApp, getApps } from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import { getFirestore as getAdminDb } from 'firebase-admin/firestore';
import jitiFactory from 'jiti';

const PROJECT_ID = 'attendancemsir';
const jiti = jitiFactory(import.meta.url, { interopDefault: true });

const unwrapDefault = (m) => (m && typeof m === 'object' && 'default' in m ? m.default : m);
const advancesHandler = unwrapDefault(jiti('../api/claims/advances.ts'));
const paymentsHandler = unwrapDefault(jiti('../api/claims/_payments.ts'));
const siteAllowanceHandler = unwrapDefault(jiti('../api/claims/_siteAllowance.ts'));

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

function getWeekdayDateInCurrentMonth(istDateStr) {
  const [y, m, d] = istDateStr.split('-').map(Number);
  for (let day = d; day >= 1; day--) {
    const dt = new Date(Date.UTC(y, m - 1, day));
    const dow = dt.getUTCDay();
    if (dow >= 1 && dow <= 5) {
      return `${String(y)}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }
  return istDateStr;
}

function getCompletedPastWeekdayForSiteAllowance(istDateStr) {
  const [y, m, d] = istDateStr.split('-').map(Number);
  for (let day = d - 1; day >= 1; day--) {
    const dt = new Date(Date.UTC(y, m - 1, day));
    const dow = dt.getUTCDay();
    if (dow >= 1 && dow <= 5) {
      const dateStr = dt.toISOString().slice(0, 10);
      return { dateStr, monthKey: dateStr.slice(0, 7) };
    }
  }
  // On 1st of month (or when no prior weekday exists in current month), use last weekday of previous month
  let cursor = new Date(Date.UTC(y, m - 1, 0));
  while (cursor.getUTCDay() === 0 || cursor.getUTCDay() === 6) {
    cursor = new Date(cursor.getTime() - 24 * 60 * 60 * 1000);
  }
  const dateStr = cursor.toISOString().slice(0, 10);
  return { dateStr, monthKey: dateStr.slice(0, 7) };
}

test('Phase 1D.2c-2 Emulator Regression: Advances, Payments & Site Allowance Integer-Paise Precision', async (t) => {
  if (!getApps().length) {
    initAdminApp({ projectId: PROJECT_ID });
  }
  const db = getAdminDb();
  const auth = getAdminAuth();
  const ist = getCurrentIstDateParts();
  const workDate = getWeekdayDateInCurrentMonth(ist.dateStr);
  const companyId = 'P1D2C2_MAIN';

  for (const col of [
    'claims',
    'advances',
    'claim_payments',
    'site_allowance_runs',
    'audit_logs',
    'claims_idempotency',
    'employees',
    'claims_settings',
    'attendance',
  ]) {
    const snap = await db.collection(`companies/${companyId}/${col}`).get();
    for (const d of snap.docs) {
      if (col === 'claims') {
        const revs = await d.ref.collection('revisions').get();
        for (const r of revs.docs) await r.ref.delete();
        const logs = await d.ref.collection('audit_logs').get();
        for (const l of logs.docs) await l.ref.delete();
      }
      await d.ref.delete();
    }
  }

  async function upsertUser({ employeeId, fullName, role, managerEmployeeId = null }) {
    const email = `p1d2c2.${employeeId.toLowerCase()}@auth.atenhr.invalid`;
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
      designation: 'Calibration Engineer',
      department: 'Calibration',
      role,
      status: 'Active',
      email: '',
      phone: '',
      shift: 'General Shift (09:00 AM - 05:30 PM)',
      geofenceEnabled: true,
      assignedGeofence: 'MSIR HQ',
      fieldWorkAuthorized: true,
      managerEmployeeId,
      authUid: userRec.uid,
      authVersion: 1,
      joiningDate: '2025-01-01',
      updatedAt: new Date().toISOString(),
    });
    const ct = await auth.createCustomToken(userRec.uid, { companyId, employeeId, role, authVersion: 1 });
    return exchangeCustomTokenForIdToken(ct);
  }

  await db.doc(`companies/${companyId}`).set({
    companyId,
    companyCode: companyId,
    companyName: 'Phase 1D2c2 Co',
    packageType: 'HRMS + Claims',
    claimsEnabled: true,
    status: 'Active',
  });

  const adminToken = await upsertUser({ employeeId: 'ADMIN', fullName: 'C2 Admin', role: 'admin' });
  await upsertUser({ employeeId: 'MGR_2', fullName: 'C2 Manager', role: 'manager' });
  await upsertUser({ employeeId: 'EMP_A1', fullName: 'Emp Advance', role: 'employee', managerEmployeeId: 'MGR_2' });
  await upsertUser({ employeeId: 'EMP_A2', fullName: 'Emp Site', role: 'employee', managerEmployeeId: 'MGR_2' });

  await t.test('1. Advances: issue, legacy-only, paise-only, mismatch diagnostic, corrupt 400, settle, return & shortfall', async () => {
    // Reject conflicting & >2-decimal inputs on issue
    const badConflict = await callApi(advancesHandler, {
      token: adminToken,
      body: {
        action: 'issue',
        employeeId: 'EMP_A1',
        customerName: 'TVS',
        siteLocation: 'Hosur',
        issuedAmount: 500,
        issuedPaise: 60000,
      },
    });
    assert.equal(badConflict.statusCode, 400);
    assert.match(badConflict.body.error, /Conflicting/i);

    const badPrec = await callApi(advancesHandler, {
      token: adminToken,
      body: {
        action: 'issue',
        employeeId: 'EMP_A1',
        customerName: 'TVS',
        siteLocation: 'Hosur',
        issuedAmount: '500.123',
      },
    });
    assert.equal(badPrec.statusCode, 400);

    // Issue with paise-only + idempotencyKey
    const issuePayload = {
      action: 'issue',
      employeeId: 'EMP_A1',
      customerName: 'TVS',
      siteLocation: 'Hosur',
      issuedPaise: 50025, // ₹500.25
      issuedDate: workDate,
      idempotencyKey: 'adv-iss-001',
    };
    const iss1 = await callApi(advancesHandler, { token: adminToken, body: issuePayload });
    assert.equal(iss1.statusCode, 200, iss1.body?.error);
    assert.equal(iss1.body.advance.issuedAmount, 500.25);
    assert.equal(iss1.body.advance.issuedPaise, 50025);
    assert.equal(iss1.body.advance.outstandingBalance, 500.25);
    assert.equal(iss1.body.advance.outstandingPaise, 50025);
    assert.equal(iss1.body.advance.moneyPrecisionVersion, 1);

    const issReplay = await callApi(advancesHandler, { token: adminToken, body: issuePayload });
    assert.equal(issReplay.statusCode, 200);
    assert.equal(issReplay.body.idempotentReplay, true);
    assert.equal(issReplay.body.advance.id, iss1.body.advance.id);

    const advId = iss1.body.advance.id;

    // Seed legacy-only advance (no *Paise) and verify adjust_manual -> cash return -> shortfall
    const legacyAdvId = `${companyId}_ADV_LEG`;
    await db.doc(`companies/${companyId}/advances/${legacyAdvId}`).set({
      id: legacyAdvId,
      companyId,
      employeeId: 'EMP_A1',
      employeeName: 'Emp Advance',
      customerName: 'Hyundai',
      siteLocation: 'Sriperumbudur',
      issuedAmount: 400,
      expensesAdjustedAmount: 0,
      cashReturnedAmount: 0,
      excessReimbursedAmount: 0,
      shortfallDueAmount: 0,
      outstandingBalance: 400,
      settlementStatus: 'Active',
      adjustments: [],
      cashReturns: [],
      shortfallReimbursements: [],
    });

    const adjMan = await callApi(advancesHandler, {
      token: adminToken,
      body: {
        action: 'adjust_manual',
        advanceId: legacyAdvId,
        category: 'meals',
        date: workDate,
        amountPaise: 55050, // ₹550.50 (exceeds ₹400 advance -> ₹150.50 shortfall)
        description: 'Site team meals',
        requestId: 'man-adj-1',
      },
    });
    assert.equal(adjMan.statusCode, 200, adjMan.body?.error);
    assert.equal(adjMan.body.advance.issuedPaise, 40000);
    assert.equal(adjMan.body.advance.expensesAdjustedPaise, 55050);
    assert.equal(adjMan.body.advance.outstandingPaise, 0);
    assert.equal(adjMan.body.advance.shortfallDuePaise, 15050);
    assert.equal(adjMan.body.advance.shortfallDueAmount, 150.5);
    assert.equal(adjMan.body.advance.adjustments[0].amountPaise, 55050);

    // Duplicate manual adjustment returns 409
    const adjDup = await callApi(advancesHandler, {
      token: adminToken,
      body: {
        action: 'adjust_manual',
        advanceId: legacyAdvId,
        category: 'meals',
        date: workDate,
        amountPaise: 55050,
        description: 'Site team meals',
        requestId: 'man-adj-1',
      },
    });
    assert.equal(adjDup.statusCode, 409);

    // Reimburse shortfall using paise-only
    const reimb = await callApi(advancesHandler, {
      token: adminToken,
      body: {
        action: 'reimburse_shortfall',
        advanceId: legacyAdvId,
        amountPaise: 15050,
        mode: 'UPI',
        referenceNo: 'UPI-SF-1',
        reimbursedDate: workDate,
        idempotencyKey: 'sf-1',
      },
    });
    assert.equal(reimb.statusCode, 200, reimb.body?.error);
    assert.equal(reimb.body.advance.excessReimbursedPaise, 15050);
    assert.equal(reimb.body.advance.shortfallDuePaise, 0);
    assert.equal(reimb.body.advance.settlementStatus, 'Settled');
    assert.equal(reimb.body.advance.shortfallReimbursements[0].amountPaise, 15050);

    // Cash return on advId (₹500.25 issued): simulate mismatch on issuedAmount vs authoritative issuedPaise
    await db.doc(`companies/${companyId}/advances/${advId}`).update({ issuedAmount: 300 }); // stale legacy 300 vs authoritative 50025
    const cashRet = await callApi(advancesHandler, {
      token: adminToken,
      body: {
        action: 'record_cash_return',
        advanceId: advId,
        amountPaise: 50025, // allowed only because authoritative issuedPaise = 50025
        mode: 'Cash',
        returnedDate: workDate,
        idempotencyKey: 'ret-1',
      },
    });
    assert.equal(cashRet.statusCode, 200, cashRet.body?.error);
    assert.equal(cashRet.body.advance.cashReturnedPaise, 50025);
    assert.equal(cashRet.body.advance.outstandingPaise, 0);
    assert.equal(cashRet.body.advance.settlementStatus, 'Settled');

    const retAudits = await db
      .collection(`companies/${companyId}/audit_logs`)
      .where('action', '==', 'ADVANCE_CASH_RETURNED')
      .get();
    assert.equal(retAudits.size, 1);
    assert.equal(retAudits.docs[0].data().details.moneyMismatchDiagnostics[0].paiseValue, 50025);
    assert.equal(retAudits.docs[0].data().details.moneyMismatchDiagnostics[0].legacyAsPaise, 30000);

    // Corrupt *Paise fails closed with 400
    await db.doc(`companies/${companyId}/advances/${advId}`).update({ issuedPaise: 12.34 });
    const corruptClose = await callApi(advancesHandler, {
      token: adminToken,
      body: { action: 'close_ledger', advanceId: advId },
    });
    assert.equal(corruptClose.statusCode, 400);
    assert.match(corruptClose.body.error, /Invalid integer paise/i);
  });

  await t.test('2. Payments: partial/full transitions, dual-write, overpayment/duplicate/concurrent blocks & corrupt fail-closed', async () => {
    const claimId = `${companyId}_EMP_A1_${ist.monthKey}`;
    await db.doc(`companies/${companyId}/claims/${claimId}`).set({
      id: claimId,
      companyId,
      employeeId: 'EMP_A1',
      employeeName: 'Emp Advance',
      managerEmployeeId: 'MGR_2',
      claimMonthKey: ist.monthKey,
      status: 'Awaiting Payment',
      totalApproved: 100, // deliberately stale vs authoritative totalApprovedPaise=15050 to prove paise authority
      totalApprovedPaise: 15050,
      totalPaid: 0,
      totalPaidPaise: 0,
      outstandingPayable: 100,
      outstandingPayablePaise: 15050,
    });

    // Reject conflicting & >2-decimal payment
    const badPay = await callApi(paymentsHandler, {
      token: adminToken,
      body: { claimId, amountPaid: 50, amountPaidPaise: 6000, paymentMode: 'Cash', paymentDate: workDate },
    });
    assert.equal(badPay.statusCode, 400);

    // Concurrent duplicate Cash payment with same idempotencyKey -> 1 succeeds (200), 1 blocked (409)
    const pay1Body = {
      claimId,
      amountPaidPaise: 10025, // ₹100.25
      paymentMode: 'Cash',
      paymentDate: workDate,
      idempotencyKey: 'pay-conc-1',
    };
    const [p1a, p1b] = await Promise.all([
      callApi(paymentsHandler, { token: adminToken, body: pay1Body }),
      callApi(paymentsHandler, { token: adminToken, body: pay1Body }),
    ]);
    const codes = [p1a.statusCode, p1b.statusCode].sort();
    assert.deepEqual(codes, [200, 409]);
    const okPay1 = p1a.statusCode === 200 ? p1a : p1b;
    assert.equal(okPay1.body.payment.amountPaid, 100.25);
    assert.equal(okPay1.body.payment.amountPaidPaise, 10025);
    assert.equal(okPay1.body.claim.status, 'Partially Paid');
    assert.equal(okPay1.body.claim.totalPaidPaise, 10025);
    assert.equal(okPay1.body.claim.outstandingPayablePaise, 5025);

    // Overpayment > ₹50.25 (5025 paise) rejected
    const overPay = await callApi(paymentsHandler, {
      token: adminToken,
      body: { claimId, amountPaidPaise: 5026, paymentMode: 'UPI', referenceNo: 'UTR-OVER', paymentDate: workDate },
    });
    assert.equal(overPay.statusCode, 400);
    assert.match(overPay.body.error, /Overpayment/i);

    // Final instalment ₹50.25 transitions to Paid
    const pay2 = await callApi(paymentsHandler, {
      token: adminToken,
      body: { claimId, amountPaid: 50.25, paymentMode: 'UPI', referenceNo: 'UTR-FIN-1', paymentDate: workDate },
    });
    assert.equal(pay2.statusCode, 200, pay2.body?.error);
    assert.equal(pay2.body.claim.status, 'Paid');
    assert.equal(pay2.body.claim.totalPaidPaise, 15050);
    assert.equal(pay2.body.claim.totalPaid, 150.5);
    assert.equal(pay2.body.claim.outstandingPayablePaise, 0);
    assert.equal(pay2.body.claim.outstandingPayable, 0);

    // Corrupt payment doc fails closed with 400
    const badClaimId = `${companyId}_EMP_A1_CORR`;
    await db.doc(`companies/${companyId}/claims/${badClaimId}`).set({
      id: badClaimId,
      companyId,
      employeeId: 'EMP_A1',
      status: 'Awaiting Payment',
      totalApprovedPaise: 12.5,
      totalPaidPaise: 0,
    });
    const corruptPay = await callApi(paymentsHandler, {
      token: adminToken,
      body: { claimId: badClaimId, amountPaidPaise: 100, paymentMode: 'Cash', paymentDate: workDate },
    });
    assert.equal(corruptPay.statusCode, 400);
  });

  await t.test('3. Site Allowance: configurable rate, dual-write runs & line items, adjust, reject, duplicate block & corrupt 400', async () => {
    await db.doc(`companies/${companyId}/claims_settings/config`).set({
      companyId,
      ownBikeRatePerKmPaise: 400,
      employeeSiteAllowance: {
        EMP_A2: { employeeId: 'EMP_A2', enabled: true, dailyRate: 60, dailyRatePaise: 7500 }, // paise authoritative ₹75.00
      },
    });
    const siteAllowanceTarget = getCompletedPastWeekdayForSiteAllowance(ist.dateStr);
    // Seed onsite record on completed weekday -> must count strictly once!
    await db.doc(`companies/${companyId}/attendance/EMP_A2_${siteAllowanceTarget.dateStr}`).set({
      id: `EMP_A2_${siteAllowanceTarget.dateStr}`,
      companyId,
      employeeId: 'EMP_A2',
      date: siteAllowanceTarget.dateStr,
      status: 'Present',
      locationData: { locationType: 'Client On-Site', policyCompliant: true },
    });

    const genRes = await callApi(siteAllowanceHandler, {
      token: adminToken,
      body: { action: 'generate', employeeId: 'EMP_A2', claimMonthKey: siteAllowanceTarget.monthKey },
    });
    assert.equal(genRes.statusCode, 200, genRes.body?.error);
    assert.equal(genRes.body.run.dailyRatePaise, 7500);
    assert.equal(genRes.body.run.dailyRate, 75);
    assert.equal(genRes.body.run.generatedPaise, 7500);
    assert.equal(genRes.body.run.generatedAmount, 75);
    assert.equal(genRes.body.run.moneyPrecisionVersion, 1);
    assert.equal(genRes.body.claim.siteAllowance.approvedPaise, 7500);
    assert.equal(genRes.body.claim.totalClaimedPaise, 7500);

    // Duplicate generation blocked 409
    const genDup = await callApi(siteAllowanceHandler, {
      token: adminToken,
      body: { action: 'generate', employeeId: 'EMP_A2', claimMonthKey: siteAllowanceTarget.monthKey },
    });
    assert.equal(genDup.statusCode, 409);

    const claimId = genRes.body.claim.id;

    // Adjust using paise-only (₹50.25 = 5025 paise)
    const adjRes = await callApi(siteAllowanceHandler, {
      token: adminToken,
      body: { action: 'adjust', claimId, approvedPaise: 5025, reason: 'Half day onsite adjustment' },
    });
    assert.equal(adjRes.statusCode, 200, adjRes.body?.error);
    assert.equal(adjRes.body.claim.siteAllowance.approvedPaise, 5025);
    assert.equal(adjRes.body.claim.siteAllowance.approvedAmount, 50.25);
    assert.equal(adjRes.body.claim.personalClaimedPaise, 5025);

    // Reject resets approvedPaise to 0
    const rejRes = await callApi(siteAllowanceHandler, {
      token: adminToken,
      body: { action: 'reject', claimId, reason: 'Not approved onsite' },
    });
    assert.equal(rejRes.statusCode, 200, rejRes.body?.error);
    assert.equal(rejRes.body.claim.siteAllowance.approvedPaise, 0);
    assert.equal(rejRes.body.claim.siteAllowance.status, 'Rejected');
    assert.equal(rejRes.body.claim.personalClaimedPaise, 0);

    // Corrupt siteAllowance.approvedPaise fails closed with 400
    await db.doc(`companies/${companyId}/claims/${claimId}`).update({
      'siteAllowance.approvedPaise': 12.5,
    });
    const corruptAdj = await callApi(siteAllowanceHandler, {
      token: adminToken,
      body: { action: 'adjust', claimId, approvedPaise: 1000, reason: 'Should fail' },
    });
    assert.equal(corruptAdj.statusCode, 400);
  });
});
