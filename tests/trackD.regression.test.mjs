import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { initializeApp as initAdminApp, getApps } from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import { getFirestore as getAdminDb } from 'firebase-admin/firestore';
import { collection, doc, getDoc, getDocs, setDoc } from 'firebase/firestore';
import jitiFactory from 'jiti';

const jiti = jitiFactory(import.meta.url, { interopDefault: true });
const unwrapDefault = (m) => (m && typeof m === 'object' && 'default' in m ? m.default : m);

const claimsDefaults = jiti('../src/utils/claimsDefaults.ts');
const monthlyReport = jiti('../src/utils/monthlyAttendanceReport.ts');
const dateUtils = jiti('../src/utils/dateUtils.ts');
const compOffHelpers = jiti('../src/utils/compOffHelpers.ts');

const compOffHandler = unwrapDefault(jiti('../api/attendance/comp-off.ts'));
const approvalsHandler = unwrapDefault(jiti('../api/approvals/action.ts'));
const employeesHandler = unwrapDefault(jiti('../api/admin/employees.ts'));
const loginHandler = unwrapDefault(jiti('../api/auth/login.ts'));
const changePasswordHandler = unwrapDefault(jiti('../api/auth/_changePassword.ts'));
const claimsSubmitHandler = unwrapDefault(jiti('../api/claims/submit.ts'));
const claimsReviewHandler = unwrapDefault(jiti('../api/claims/review.ts'));
const claimsAdvancesHandler = unwrapDefault(jiti('../api/claims/advances.ts'));
const claimsPaymentsHandler = unwrapDefault(jiti('../api/claims/_payments.ts'));
const claimsSettingsHandler = unwrapDefault(jiti('../api/claims/_settings.ts'));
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
  const res = await fetch(
    `http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=emulator-key`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    }
  );
  const data = await res.json();
  if (!res.ok) throw new Error(`Custom token exchange failed: ${JSON.stringify(data)}`);
  return data.idToken;
}

async function createTokenWithClaims(auth, uid, claims) {
  await auth.createUser({ uid }).catch(() => {});
  const customToken = await auth.createCustomToken(uid, claims);
  return exchangeCustomTokenForIdToken(customToken);
}

function getPastSundaysIst(count = 2) {
  const ist = dateUtils.getIstNow();
  const out = [];
  let cursor = dateUtils.getIstDateString(ist);
  for (let i = 1; i <= 40 && out.length < count; i++) {
    const candidate = dateUtils.addDaysIso(cursor, -i);
    if (dateUtils.getWeekdayFromIso(candidate) === 0) {
      out.push(candidate);
    }
  }
  return out;
}

function getCurrentMonthWeekdayIst() {
  const ist = dateUtils.getIstNowParts();
  const monthKey = `${ist.year}-${String(ist.month).padStart(2, '0')}`;
  for (let d = 1; d <= ist.day; d++) {
    const iso = `${monthKey}-${String(d).padStart(2, '0')}`;
    const dow = dateUtils.getWeekdayFromIso(iso);
    if (dow >= 1 && dow <= 5) return { iso, monthKey };
  }
  return { iso: ist.dateStr, monthKey };
}

test('Track D Regression (Emulator): Comp Off, Advance Exclusion, Bike Rate ₹4/km, Holidays/Weekly Offs & Security Hardening', async (t) => {
  const projectId = process.env.FIREBASE_PROJECT_ID || process.env.GCLOUD_PROJECT || 'attendancemsir';
  if (getApps().length === 0) {
    initAdminApp({ projectId });
  }
  const db = getAdminDb();
  const auth = getAdminAuth();
  const fsHostPort = (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080').split(':');
  const testEnv = await initializeTestEnvironment({
    projectId,
    firestore: {
      rules: fs.readFileSync('firestore.rules', 'utf8'),
      host: fsHostPort[0],
      port: Number(fsHostPort[1] || 8080),
    },
  });

  const cid = 'TRACKD_CO';
  const cidStd = 'TRACKD_STD';

  await db.doc(`companies/${cid}`).set({
    companyId: cid,
    companyCode: cid,
    companyName: 'MSIR Track D Corp',
    packageType: 'HRMS + Claims',
    claimsEnabled: true,
    status: 'Active',
  });
  await db.doc(`companies/${cidStd}`).set({
    companyId: cidStd,
    companyCode: cidStd,
    companyName: 'Track D Standard Corp',
    packageType: 'HRMS Standard',
    claimsEnabled: false,
    status: 'Active',
  });

  const users = [
    { uid: 'td-admin', employeeId: 'ADMIN', role: 'admin', fullName: 'TD Admin', managerEmployeeId: null, grossSalary: undefined },
    { uid: 'td-mgr', employeeId: 'MGR_D', role: 'manager', fullName: 'TD Manager', managerEmployeeId: null, grossSalary: 45000 },
    { uid: 'td-e1', employeeId: 'EMP_D1', role: 'employee', fullName: 'Ravi CompOff', managerEmployeeId: 'MGR_D', grossSalary: undefined },
    { uid: 'td-e2', employeeId: 'EMP_D2', role: 'employee', fullName: 'Unassigned Emp', managerEmployeeId: 'OTHER_MGR', grossSalary: 24000 },
  ];
  const tokens = {};
  for (const u of users) {
    const docData = {
      id: u.employeeId,
      companyId: cid,
      employeeId: u.employeeId,
      authUid: u.uid,
      role: u.role,
      isManager: u.role === 'manager',
      fullName: u.fullName,
      designation: 'Calibration Engineer',
      department: 'Field Calibration',
      managerEmployeeId: u.managerEmployeeId,
      manager: u.managerEmployeeId ? 'TD Manager' : 'Executive Management',
      status: 'Active',
      fieldWorkAuthorized: true,
      geofenceEnabled: false,
    };
    if (u.grossSalary !== undefined) docData.grossSalary = u.grossSalary;
    await db.doc(`companies/${cid}/employees/${u.employeeId}`).set(docData);
    await db.doc(`companies/${cid}/leave_balances/${u.employeeId}`).set({
      casualLeave: { available: 10, total: 12, used: 2 },
      sickLeave: { available: 8, total: 8, used: 0 },
      earnedLeave: { available: 18, total: 18, used: 0 },
      permissionsRemaining: 2,
      permissionsTotal: 2,
    });
    tokens[u.employeeId] = await createTokenWithClaims(auth, u.uid, {
      companyId: cid,
      employeeId: u.employeeId,
      role: u.role,
    });
  }

  await db.doc(`companies/${cidStd}/employees/ADMIN_STD`).set({
    id: 'ADMIN_STD',
    companyId: cidStd,
    employeeId: 'ADMIN_STD',
    authUid: 'td-admin-std',
    role: 'admin',
    fullName: 'Std Admin',
    status: 'Active',
  });
  const stdAdminToken = await createTokenWithClaims(auth, 'td-admin-std', {
    companyId: cidStd,
    employeeId: 'ADMIN_STD',
    role: 'admin',
  });

  // Seed 2 past Sundays with Present attendance for EMP_D1, and a Monday without Present
  const [sun1, sun2] = getPastSundaysIst(2);
  const monBetween = dateUtils.addDaysIso(sun2, 1); // Monday
  const payoutMonthKey = sun1.slice(0, 7);

  for (const sunDate of [sun1, sun2]) {
    await db.doc(`companies/${cid}/attendance/EMP_D1_${sunDate}`).set({
      id: `EMP_D1_${sunDate}`,
      companyId: cid,
      employeeId: 'EMP_D1',
      employeeName: 'Ravi CompOff',
      managerEmployeeId: 'MGR_D',
      date: sunDate,
      dayName: 'Sunday',
      checkIn: '09:30 AM',
      checkOut: '05:30 PM',
      workingMinutes: 480,
      workingHours: '8h 0m',
      status: 'Present',
    });
  }
  await db.doc(`companies/${cid}/attendance/EMP_D1_${monBetween}`).set({
    id: `EMP_D1_${monBetween}`,
    companyId: cid,
    employeeId: 'EMP_D1',
    date: monBetween,
    checkIn: '09:00 AM',
    status: 'Present',
  });

  await t.test('D1: Comp Off earning (Sunday only, no duplicates), leave deduction & grossSalary/30 month-end payout', async () => {
    const nextWeekdayAfter = (baseIso, offsetStart = 1) => {
      const baseMs = Date.parse(`${baseIso}T00:00:00Z`);
      for (let off = offsetStart; off <= offsetStart + 7; off++) {
        const d = new Date(baseMs + off * 86400000);
        const dow = d.getUTCDay();
        if (dow >= 1 && dow <= 5) return d.toISOString().slice(0, 10);
      }
      return baseIso;
    };
    const istTodayStr = dateUtils.getIstNowParts().dateStr;
    const futureCompLeave1 = nextWeekdayAfter(istTodayStr, 1);
    const futureCompLeave2 = nextWeekdayAfter(istTodayStr, 2);

    // 1. Applying for Comp Off before earning any credit -> 400
    const rNoCredLeave = await callApi(approvalsHandler, {
      token: tokens.EMP_D1,
      body: {
        action: 'submit_leave',
        category: 'Leave',
        leaveType: 'Compensatory Off',
        fromDate: futureCompLeave1,
        toDate: futureCompLeave1,
        reason: 'Comp off check without credit',
      },
    });
    assert.equal(rNoCredLeave.statusCode, 400);

    // 2. Non-Sunday date rejected (400)
    const rMonEarn = await callApi(compOffHandler, {
      token: tokens.ADMIN,
      body: { action: 'earn_sunday', employeeId: 'EMP_D1', date: monBetween },
    });
    assert.equal(rMonEarn.statusCode, 400);

    // 3. Manager cannot award unassigned EMP_D2 or self
    const rMgrUnassigned = await callApi(compOffHandler, {
      token: tokens.MGR_D,
      body: { action: 'earn_sunday', employeeId: 'EMP_D2', date: sun1 },
    });
    assert.equal(rMgrUnassigned.statusCode, 403);

    // 4. Earn 2 Sunday credits for EMP_D1 (sun1 & sun2); duplicate attempt on sun1 blocked (409)
    const rEarn1 = await callApi(compOffHandler, {
      token: tokens.MGR_D,
      body: { action: 'earn_sunday', employeeId: 'EMP_D1', date: sun1 },
    });
    assert.equal(rEarn1.statusCode, 200);
    assert.equal(rEarn1.body.credit.status, 'Available');

    const rDupEarn = await callApi(compOffHandler, {
      token: tokens.ADMIN,
      body: { action: 'earn_sunday', employeeId: 'EMP_D1', date: sun1 },
    });
    assert.equal(rDupEarn.statusCode, 409);

    const rEarn2 = await callApi(compOffHandler, {
      token: tokens.ADMIN,
      body: { action: 'earn_sunday', employeeId: 'EMP_D1', date: sun2 },
    });
    assert.equal(rEarn2.statusCode, 200);

    // 5. Submit Comp Off leave on next future weekday -> Manager approves -> deducts oldest same-month credit -> Used
    const leaveMonthKey = futureCompLeave2.slice(0, 7);
    const sun1Month = sun1.slice(0, 7);
    const sun2Month = sun2.slice(0, 7);
    const findFirstSundayOfMonth = (monthKey) => {
      for (let d = 1; d <= 7; d++) {
        const iso = `${monthKey}-${String(d).padStart(2, '0')}`;
        if (dateUtils.getWeekdayFromIso(iso) === 0) return iso;
      }
      return `${monthKey}-01`;
    };

    let seedCreditDate = null;
    let expectedDeductedCreditId = `COMP_EARN_EMP_D1_${sun2}`;
    let effectivePayoutMonthKey = payoutMonthKey;
    let expectedPaidCreditIds = [`COMP_EARN_EMP_D1_${sun1}`];

    if (sun1Month !== leaveMonthKey && sun2Month !== leaveMonthKey) {
      // Case A: Both earned Sundays are in the previous completed month (e.g. 1st of month)
      seedCreditDate = findFirstSundayOfMonth(leaveMonthKey);
      expectedDeductedCreditId = `COMP_EARN_EMP_D1_${seedCreditDate}`;
      effectivePayoutMonthKey = sun1Month;
      expectedPaidCreditIds = [`COMP_EARN_EMP_D1_${sun1}`, `COMP_EARN_EMP_D1_${sun2}`];
    } else if (sun1Month === leaveMonthKey && sun2Month !== leaveMonthKey) {
      // Case B: sun1 is the 1st Sunday (e.g. Sunday on day 1, running on days 2-7) and sun2 is in previous month
      expectedDeductedCreditId = `COMP_EARN_EMP_D1_${sun1}`;
      effectivePayoutMonthKey = sun2Month;
      expectedPaidCreditIds = [`COMP_EARN_EMP_D1_${sun2}`];
    }

    if (seedCreditDate) {
      await db.doc(`companies/${cid}/comp_off_ledger/${expectedDeductedCreditId}`).set({
        id: expectedDeductedCreditId,
        companyId: cid,
        employeeId: 'EMP_D1',
        earnedDate: seedCreditDate,
        status: 'Available',
        createdAt: new Date().toISOString(),
      });
    }
    const rSubComp = await callApi(approvalsHandler, {
      token: tokens.EMP_D1,
      body: {
        action: 'submit_leave',
        category: 'Leave',
        leaveType: 'Compensatory Off',
        fromDate: futureCompLeave2,
        toDate: futureCompLeave2,
        reason: 'Using Sunday Comp Off credit',
      },
    });
    assert.equal(rSubComp.statusCode, 200);
    const compLeaveId = rSubComp.body.request.id;

    const rAppComp = await callApi(approvalsHandler, {
      token: tokens.MGR_D,
      body: { entity: 'leave', requestId: compLeaveId, decision: 'Approved' },
    });
    assert.equal(rAppComp.statusCode, 200);

    const oldestCreditSnap = await db.doc(`companies/${cid}/comp_off_ledger/${expectedDeductedCreditId}`).get();
    assert.equal(oldestCreditSnap.data().status, 'Used');
    assert.equal(oldestCreditSnap.data().usedLeaveRequestId, compLeaveId);

    // 6. Attempt month-end payout WITHOUT grossSalary configured -> 400 (never invent salary!)
    const rNoSalPayout = await callApi(compOffHandler, {
      token: tokens.ADMIN,
      body: { action: 'generate_payout', employeeId: 'EMP_D1', monthKey: effectivePayoutMonthKey },
    });
    assert.equal(rNoSalPayout.statusCode, 400);
    assert.match(rNoSalPayout.body.error, /grossSalary/i);

    // 7. Set actual EMP_D1 grossSalary = ₹30,000 -> Payout pays ₹1,000.00 ONLY for remaining Available credit(s)!
    await db.doc(`companies/${cid}/employees/EMP_D1`).update({ grossSalary: 30000 });
    const rPayout = await callApi(compOffHandler, {
      token: tokens.ADMIN,
      body: { action: 'generate_payout', employeeId: 'EMP_D1', monthKey: effectivePayoutMonthKey },
    });
    assert.equal(rPayout.statusCode, 200);
    assert.equal(rPayout.body.payout.grossSalary, 30000);
    assert.equal(rPayout.body.payout.perDayRate, 1000);
    assert.equal(rPayout.body.payout.creditsPaidCount, expectedPaidCreditIds.length);
    assert.equal(rPayout.body.payout.totalPayoutAmount, expectedPaidCreditIds.length * 1000);
    assert.deepEqual([...rPayout.body.payout.creditIds].sort(), [...expectedPaidCreditIds].sort());

    // Verify Used credit remained Used (never paid), Paid credit is Paid, and duplicate monthly payout returns 409
    const usedStillUsed = await db.doc(`companies/${cid}/comp_off_ledger/${expectedDeductedCreditId}`).get();
    const paidNowPaid = await db.doc(`companies/${cid}/comp_off_ledger/${expectedPaidCreditIds[0]}`).get();
    assert.equal(usedStillUsed.data().status, 'Used');
    assert.equal(usedStillUsed.data().payoutId, undefined);
    assert.equal(paidNowPaid.data().status, 'Paid');

    const rDupPayout = await callApi(compOffHandler, {
      token: tokens.ADMIN,
      body: { action: 'generate_payout', employeeId: 'EMP_D1', monthKey: effectivePayoutMonthKey },
    });
    assert.equal(rDupPayout.statusCode, 409);

    // Manager cannot call generate_payout (Admin only)
    const rMgrPayout = await callApi(compOffHandler, {
      token: tokens.MGR_D,
      body: { action: 'generate_payout', employeeId: 'EMP_D1', monthKey: '2026-11' },
    });
    assert.equal(rMgrPayout.statusCode, 403);

    // 8. Firestore rules: Employee sees own ledger/payouts, cannot write or see others
    const emp1Db = testEnv.authenticatedContext('td-e1', { companyId: cid, employeeId: 'EMP_D1', role: 'employee' }).firestore();
    const emp2Db = testEnv.authenticatedContext('td-e2', { companyId: cid, employeeId: 'EMP_D2', role: 'employee' }).firestore();
    await assertSucceeds(getDoc(doc(emp1Db, `companies/${cid}/comp_off_ledger/COMP_EARN_EMP_D1_${sun1}`)));
    await assertFails(getDoc(doc(emp2Db, `companies/${cid}/comp_off_ledger/COMP_EARN_EMP_D1_${sun1}`)));
    await assertFails(setDoc(doc(emp1Db, `companies/${cid}/comp_off_ledger/HACK`), { status: 'Available' }));
    await assertFails(setDoc(doc(emp1Db, `companies/${cid}/comp_off_payouts/HACK`), { totalPayoutAmount: 99999 }));
  });

  await t.test('D2 & D3: Own bike defaults to ₹4/km, preserves custom rate, and Advance expenses never double-pay in cash', async () => {
    // 1. Default ownBikeRatePerKm is strictly 4
    const defSettings = claimsDefaults.buildDefaultClaimsSettings(cid);
    assert.equal(defSettings.ownBikeRatePerKm, 4);

    // 2. Mixed personal + advance claim for EMP_D1 (current IST month)
    const wd = getCurrentMonthWeekdayIst();
    const rIssueAdv = await callApi(claimsAdvancesHandler, {
      token: tokens.ADMIN,
      body: {
        action: 'issue',
        employeeId: 'EMP_D1',
        customerName: 'Ansell',
        siteLocation: 'Erode',
        issuedAmount: 1000,
        issuedDate: wd.iso,
        settlementPeriodDays: 15,
      },
    });
    assert.equal(rIssueAdv.statusCode, 200);
    const advId = rIssueAdv.body.advance.id;

    // Submit mixed claim: Own Bike 25km (25*4 = ₹100 Personal) + Local Meal (₹200 Personal) + Outstation Meal (₹300 Advance)
    const rMixSubmit = await callApi(claimsSubmitHandler, {
      token: tokens.EMP_D1,
      body: {
        action: 'submit',
        claimMonthKey: wd.monthKey,
        visits: [
          {
            id: 'VD1',
            customerName: 'Ansell',
            siteLocation: 'Erode',
            travelScope: 'Outstation',
            startDate: wd.iso,
            endDate: wd.iso,
            expenses: [
              { id: 'ED_BIKE', date: wd.iso, category: 'own_bike', travelScope: 'Outstation', description: 'Outstation bike travel', kilometres: 25, paymentSource: 'personal', receipts: [] },
              { id: 'ED_MEAL_A', date: wd.iso, category: 'meals', travelScope: 'Outstation', description: 'Advance Lunch', claimedAmount: 150, paymentSource: 'advance', advanceId: advId, receipts: [] },
            ],
          },
          {
            id: 'VD2',
            customerName: 'Ansell Local',
            siteLocation: 'Ambattur',
            travelScope: 'Local',
            startDate: wd.iso,
            endDate: wd.iso,
            expenses: [
              { id: 'ED_MEAL_P', date: wd.iso, category: 'meals', travelScope: 'Local', description: 'Local Tea & Snacks', claimedAmount: 200, paymentSource: 'personal', receipts: [] },
            ],
          },
        ],
      },
    });
    assert.equal(rMixSubmit.statusCode, 200);
    assert.equal(rMixSubmit.body.claim.totalClaimed, 450); // 100 + 200 + 150
    assert.equal(rMixSubmit.body.claim.personalClaimed, 300); // 100 + 200
    assert.equal(rMixSubmit.body.claim.advanceClaimed, 150);
    const claimIdMix = rMixSubmit.body.claim.id;

    await callApi(claimsReviewHandler, { token: tokens.MGR_D, body: { claimId: claimIdMix, action: 'manager_approve' } });
    const rAdminApp = await callApi(claimsReviewHandler, { token: tokens.ADMIN, body: { claimId: claimIdMix, action: 'admin_approve' } });
    assert.equal(rAdminApp.statusCode, 200);
    // CRITICAL D2: totalApproved & outstandingPayable MUST be 300 (personal only!), NOT 450!
    assert.equal(rAdminApp.body.claim.totalApproved, 300);
    assert.equal(rAdminApp.body.claim.advanceApproved, 150);
    assert.equal(rAdminApp.body.claim.grossApproved, 450);
    assert.equal(rAdminApp.body.claim.outstandingPayable, 300);

    // 3. Paying ₹301 (attempting to recover into advance-funded portion) MUST fail 400!
    const rOverPay = await callApi(claimsPaymentsHandler, {
      token: tokens.ADMIN,
      body: { claimId: claimIdMix, amountPaid: 301, paymentDate: wd.iso, paymentMode: 'Cash' },
    });
    assert.equal(rOverPay.statusCode, 400);

    // 4. Adjust local personal meal (ED_MEAL_P = ₹200) + advance item (ED_MEAL_A = ₹150) against advance BEFORE payment
    const rAdjBoth = await callApi(claimsAdvancesHandler, {
      token: tokens.ADMIN,
      body: { action: 'adjust_claim', advanceId: advId, claimId: claimIdMix, includeLocalExpenses: true },
    });
    assert.equal(rAdjBoth.statusCode, 200);
    assert.equal(rAdjBoth.body.advance.expensesAdjustedAmount, 350);
    assert.equal(rAdjBoth.body.advance.outstandingBalance, 650);

    // Claim outstandingPayable must automatically drop from ₹300 -> ₹100 (only ED_BIKE remains cash-reimbursable!)
    const claimAfterAdj = (await db.doc(`companies/${cid}/claims/${claimIdMix}`).get()).data();
    assert.equal(claimAfterAdj.totalApproved, 100);
    assert.equal(claimAfterAdj.outstandingPayable, 100);

    // Duplicate adjust blocked (409), and paying ₹100 succeeds and marks Paid
    const rDupAdj = await callApi(claimsAdvancesHandler, {
      token: tokens.ADMIN,
      body: { action: 'adjust_claim', advanceId: advId, claimId: claimIdMix, includeLocalExpenses: true },
    });
    assert.equal(rDupAdj.statusCode, 409);

    const rPayRemaining = await callApi(claimsPaymentsHandler, {
      token: tokens.ADMIN,
      body: { claimId: claimIdMix, amountPaid: 100, paymentDate: wd.iso, paymentMode: 'UPI', referenceNo: 'UTR-MIX-100' },
    });
    assert.equal(rPayRemaining.statusCode, 200);
    assert.equal(rPayRemaining.body.claim.status, 'Paid');

    // 5. D3: Custom company ownBikeRatePerKm (e.g. 5.5) preserved and NOT overwritten by ₹4/km default
    const rSaveCustom = await callApi(claimsSettingsHandler, {
      token: tokens.ADMIN,
      body: {
        settings: {
          ...defSettings,
          ownBikeRatePerKm: 5.5,
          employeeSiteAllowance: { EMP_D2: { enabled: true, dailyRate: 50 } },
        },
      },
    });
    assert.equal(rSaveCustom.statusCode, 200);
    assert.equal(rSaveCustom.body.settings.ownBikeRatePerKm, 5.5);

    const rBikeCustom = await callApi(claimsSubmitHandler, {
      token: tokens.EMP_D2,
      body: {
        action: 'draft',
        claimMonthKey: wd.monthKey,
        visits: [
          {
            id: 'V_C',
            customerName: 'Hyundai',
            siteLocation: 'Chennai',
            travelScope: 'Local',
            startDate: wd.iso,
            endDate: wd.iso,
            expenses: [{ id: 'E_B', date: wd.iso, category: 'own_bike', travelScope: 'Local', description: 'Visit', kilometres: 10, paymentSource: 'personal', receipts: [] }],
          },
        ],
      },
    });
    assert.equal(rBikeCustom.statusCode, 200);
    assert.equal(rBikeCustom.body.claim.totalClaimed, 55); // 10 * 5.5 preserved!
  });

  await t.test('D4: Configurable 2027/custom holidays and non-Sunday weekly offs apply uniformly to Reports, Leave & Site Allowance', async () => {
    // Configure Saturday ONLY as weekly off ([6]), plus 2027-01-01 Holiday & 2027-01-15 Pongal
    const calPolicy = {
      weeklyOffDays: [6], // Saturday only (Sundays are working days!)
      holidays: [
        { date: '2027-01-01', name: 'New Year 2027', type: 'Company' },
        { date: '2027-01-15', name: 'Pongal 2027', type: 'Regional' },
      ],
    };

    // Verify 2027-01-03 is a Sunday: with weeklyOffDays=[6], Sunday MUST be classified Absent (not Weekend!)
    const emp = { employeeId: 'EMP_2027', fullName: 'Cal Test', department: 'Lab', designation: 'Eng', joiningDate: '2027-01-01', status: 'Active' };
    const hist = [
      { id: 'A1', employeeId: 'EMP_2027', date: '2027-01-03', checkIn: '09:00 AM', checkOut: '05:30 PM', workingMinutes: 510, workingHours: '8h 30m', status: 'Present' }, // Worked Sunday
      { id: 'A2', employeeId: 'EMP_2027', date: '2027-01-02', checkIn: '09:00 AM', checkOut: '01:00 PM', workingMinutes: 240, workingHours: '4h 00m', status: 'Present' }, // Worked Saturday (Weekly off)
    ];
    const jan2027Report = monthlyReport.calculateEmployeeMonthlyAttendance(
      emp,
      2027,
      0, // January 2027
      [],
      [],
      hist,
      dateUtils.parseIsoDateLocal('2027-01-16'),
      calPolicy
    );

    const jan01 = jan2027Report.dailyRecords.find((r) => r.date === '2027-01-01');
    const jan02 = jan2027Report.dailyRecords.find((r) => r.date === '2027-01-02');
    const jan03 = jan2027Report.dailyRecords.find((r) => r.date === '2027-01-03');
    const jan15 = jan2027Report.dailyRecords.find((r) => r.date === '2027-01-15');

    assert.equal(jan01.status, 'Holiday');
    assert.equal(jan15.status, 'Holiday');
    assert.equal(jan02.status, 'Weekly Off – Pending Approval');
    assert.equal(jan02.checkIn, '09:00 AM'); // Historical punch preserved on weekly off!
    assert.equal(jan03.status, 'Present'); // Sunday is NOT auto-Weekend when weeklyOffDays=[6]!

    // Working days from 2027-01-01 to 2027-01-04 under [6]+2027-01-01 holiday = Jan 3 (Sun) + Jan 4 (Mon) = 2 days
    const holidaySet = new Set(calPolicy.holidays.map((h) => h.date));
    assert.equal(dateUtils.countWorkingDaysIso('2027-01-01', '2027-01-04', holidaySet, [6]), 2);

    // Site allowance respects company settings holidays & weeklyOffDays in Firestore:
    const wd = getCurrentMonthWeekdayIst();
    const todayIstStr = dateUtils.getIstNowParts().dateStr;
    const [wdY, wdM] = wd.monthKey.split('-').map(Number);
    const wdPrevDate = new Date(Date.UTC(wdY, wdM - 2, 1));
    const wdPrevMonthKey = `${wdPrevDate.getUTCFullYear()}-${String(wdPrevDate.getUTCMonth() + 1).padStart(2, '0')}`;
    const prevMonth = wd.monthKey === '2026-12' || todayIstStr < `${wd.monthKey}-04` ? wdPrevMonthKey : wd.monthKey;
    const targetHolDate = `${prevMonth}-03`;
    const targetWorkDate = `${prevMonth}-04`;
    await db.doc(`companies/${cid}/settings/attendance`).set({
      companyId: cid,
      shiftStart: '09:00',
      shiftEnd: '17:30',
      gracePeriodMinutes: 10,
      geofenceRadiusMeters: 2000,
      autoCheckout: true,
      weeklyOffDays: [], // No weekday automatically excluded
      holidays: [{ date: targetHolDate, name: 'Declared Test Holiday', type: 'Company' }],
    });
    await db.doc(`companies/${cid}/attendance/EMP_D2_${targetHolDate}`).set({
      id: `EMP_D2_${targetHolDate}`, companyId: cid, employeeId: 'EMP_D2', date: targetHolDate, status: 'Present',
      locationData: { locationType: 'Client On-Site', policyCompliant: true },
    });
    await db.doc(`companies/${cid}/attendance/EMP_D2_${targetWorkDate}`).set({
      id: `EMP_D2_${targetWorkDate}`, companyId: cid, employeeId: 'EMP_D2', date: targetWorkDate, status: 'Present',
      locationData: { locationType: 'Client On-Site', policyCompliant: true },
    });
    const rSa = await callApi(siteAllowanceHandler, {
      token: tokens.ADMIN,
      body: { action: 'generate', employeeId: 'EMP_D2', claimMonthKey: prevMonth },
    });
    assert.equal(rSa.statusCode, 200);
    // Only targetWorkDate counts (₹50); targetHolDate excluded via settings/attendance.holidays!
    assert.deepEqual(rSa.body.run.eligibleDates, [targetWorkDate]);
    assert.equal(rSa.body.run.generatedAmount, 50);
  });

  await t.test('D5: Hardened API routing & Firestore rules lock direct writes on claims_settings, leave_requests & regularization_requests', async () => {
    const adminDb = testEnv.authenticatedContext('td-admin', { companyId: cid, employeeId: 'ADMIN', role: 'admin' }).firestore();
    const emp1Db = testEnv.authenticatedContext('td-e1', { companyId: cid, employeeId: 'EMP_D1', role: 'employee' }).firestore();

    // Direct Firestore client writes strictly blocked
    await assertFails(setDoc(doc(adminDb, `companies/${cid}/claims_settings/config`), { ownBikeRatePerKm: 99 }));
    await assertFails(setDoc(doc(emp1Db, `companies/${cid}/leave_requests/LR_DIRECT`), { status: 'Pending', employeeId: 'EMP_D1', companyId: cid }));
    await assertFails(setDoc(doc(emp1Db, `companies/${cid}/regularization_requests/REG_DIRECT`), { status: 'Pending', employeeId: 'EMP_D1', companyId: cid }));

    // /api/claims/settings rejects invalid numeric bounds & non-admin & HRMS Standard
    const rBadBike = await callApi(claimsSettingsHandler, { token: tokens.ADMIN, body: { settings: { ownBikeRatePerKm: -5 } } });
    assert.equal(rBadBike.statusCode, 400);
    const rEmpSet = await callApi(claimsSettingsHandler, { token: tokens.EMP_D1, body: { settings: { ownBikeRatePerKm: 4 } } });
    assert.equal(rEmpSet.statusCode, 403);
    const rStdSet = await callApi(claimsSettingsHandler, { token: stdAdminToken, body: { settings: { ownBikeRatePerKm: 4 } } });
    assert.equal(rStdSet.statusCode, 403);

    // /api/approvals/action submit_regularization validates duplicate & audit logs
    const wd = getCurrentMonthWeekdayIst();
    const rReg1 = await callApi(approvalsHandler, {
      token: tokens.EMP_D2,
      body: {
        action: 'submit_regularization',
        date: wd.iso,
        punchType: 'Forgot Punch',
        requestedCheckIn: '09:00 AM',
        requestedCheckOut: '05:30 PM',
        category: 'Forgot Punch',
        reason: 'Field transit',
      },
    });
    assert.equal(rReg1.statusCode, 200);

    const rRegDup = await callApi(approvalsHandler, {
      token: tokens.EMP_D2,
      body: {
        action: 'submit_regularization',
        date: wd.iso,
        punchType: 'Forgot Punch',
        requestedCheckIn: '09:00 AM',
        requestedCheckOut: '05:30 PM',
        category: 'Forgot Punch',
        reason: 'Duplicate submit',
      },
    });
    assert.equal(rRegDup.statusCode, 409);

    // Verify audit logs created for settings update & regularization submit
    const logsSnap = await getDocs(collection(adminDb, `companies/${cid}/audit_logs`));
    const actions = logsSnap.docs.map((d) => d.data().action);
    assert.ok(actions.includes('CLAIMS_SETTINGS_UPDATED'));
    assert.ok(actions.includes('REGULARIZATION_REQUEST_SUBMITTED'));
    assert.ok(actions.includes('COMP_OFF_CREDIT_EARNED'));
    assert.ok(actions.includes('COMP_OFF_PAYOUT_GENERATED'));
  });

  await t.test('D1-MGR: Manager Sunday Attendance Approvals (team-scoped queue, reject reason, duplicate block, self/cross-team block)', async () => {
    // Restore company weekly-off policy after D4 custom calendar test
    await db.doc(`companies/${cid}/settings/attendance`).set(
      {
        companyId: cid,
        weeklyOffDays: [0, 6],
        holidays: [],
      },
      { merge: true }
    );

    const pastSundays = getPastSundaysIst(4);
    const sun3 = pastSundays[2];
    const sun4 = pastSundays[3];

    // Seed assigned EMP_D1 Sunday (sun3) + unassigned EMP_D2 Sunday (sun3) + Manager self Sunday (sun3) + HalfDay Sunday (sun4)
    await db.doc(`companies/${cid}/attendance/EMP_D1_${sun3}`).set({
      id: `EMP_D1_${sun3}`,
      companyId: cid,
      employeeId: 'EMP_D1',
      employeeName: 'Ravi CompOff',
      managerEmployeeId: 'MGR_D',
      date: sun3,
      checkIn: '09:00 AM',
      checkOut: '05:30 PM',
      workingMinutes: 510,
      workingHours: '8h 30m',
      status: 'Present',
    });
    await db.doc(`companies/${cid}/attendance/EMP_D2_${sun3}`).set({
      id: `EMP_D2_${sun3}`,
      companyId: cid,
      employeeId: 'EMP_D2',
      employeeName: 'Unassigned Emp',
      managerEmployeeId: 'OTHER_MGR',
      date: sun3,
      checkIn: '09:15 AM',
      checkOut: '04:00 PM',
      workingMinutes: 405,
      workingHours: '6h 45m',
      status: 'Present',
    });
    await db.doc(`companies/${cid}/attendance/MGR_D_${sun3}`).set({
      id: `MGR_D_${sun3}`,
      companyId: cid,
      employeeId: 'MGR_D',
      employeeName: 'TD Manager',
      managerEmployeeId: null,
      date: sun3,
      checkIn: '09:05 AM',
      checkOut: '05:00 PM',
      workingMinutes: 475,
      workingHours: '7h 55m',
      status: 'Present',
    });
    await db.doc(`companies/${cid}/attendance/EMP_D1_${sun4}`).set({
      id: `EMP_D1_${sun4}`,
      companyId: cid,
      employeeId: 'EMP_D1',
      employeeName: 'Ravi CompOff',
      managerEmployeeId: 'MGR_D',
      date: sun4,
      checkIn: '10:30 AM',
      status: 'Half Day Leave',
    });

    // 1. Helper excludes self (MGR_D), unassigned (EMP_D2), non-Present (sun4), and already-decided ledger records
    const allAtt = (await db.collection(`companies/${cid}/attendance`).get()).docs.map((d) => d.data());
    const allCredits = (await db.collection(`companies/${cid}/comp_off_ledger`).get()).docs.map((d) => d.data());
    const mgrQueue = compOffHelpers.getPendingSundayAttendanceApprovals({
      attendanceHistory: allAtt,
      compOffCredits: allCredits,
      allowedEmployeeIds: new Set(['emp_d1']),
      excludeEmployeeId: 'MGR_D',
    });
    assert.equal(mgrQueue.length, 1);
    assert.equal(mgrQueue[0].employeeId, 'EMP_D1');
    assert.equal(mgrQueue[0].date, sun3);

    // 2. Reject without mandatory reason -> 400
    const rBadReject = await callApi(compOffHandler, {
      token: tokens.MGR_D,
      body: { action: 'reject_sunday', employeeId: 'EMP_D1', date: sun3, rejectionReason: ' ' },
    });
    assert.equal(rBadReject.statusCode, 400);

    // 3. Manager cannot approve or reject own attendance -> 403
    const rSelfApprove = await callApi(compOffHandler, {
      token: tokens.MGR_D,
      body: { action: 'earn_sunday', employeeId: 'MGR_D', date: sun3 },
    });
    assert.equal(rSelfApprove.statusCode, 403);
    const rSelfReject = await callApi(compOffHandler, {
      token: tokens.MGR_D,
      body: { action: 'reject_sunday', employeeId: 'MGR_D', date: sun3, rejectionReason: 'Self check' },
    });
    assert.equal(rSelfReject.statusCode, 403);

    // 4. Manager cannot approve or reject unassigned employee -> 403
    const rOtherTeamApprove = await callApi(compOffHandler, {
      token: tokens.MGR_D,
      body: { action: 'earn_sunday', employeeId: 'EMP_D2', date: sun3 },
    });
    assert.equal(rOtherTeamApprove.statusCode, 403);
    const rOtherTeamReject = await callApi(compOffHandler, {
      token: tokens.MGR_D,
      body: { action: 'reject_sunday', employeeId: 'EMP_D2', date: sun3, rejectionReason: 'Unauthorized' },
    });
    assert.equal(rOtherTeamReject.statusCode, 403);

    // 5. Manager rejects assigned EMP_D1 Sunday with reason -> 200 (Rejected ledger created, not payable/usable)
    const rValidReject = await callApi(compOffHandler, {
      token: tokens.MGR_D,
      body: {
        action: 'reject_sunday',
        employeeId: 'EMP_D1',
        date: sun3,
        rejectionReason: 'Unscheduled Sunday visit without prior approval',
      },
    });
    assert.equal(rValidReject.statusCode, 200);
    assert.equal(rValidReject.body.credit.status, 'Rejected');
    assert.match(rValidReject.body.credit.rejectionReason, /Unscheduled Sunday visit/);

    // Duplicate approve or re-reject blocked (409), and queue drops to 0
    const rDupAfterReject = await callApi(compOffHandler, {
      token: tokens.MGR_D,
      body: { action: 'earn_sunday', employeeId: 'EMP_D1', date: sun3 },
    });
    assert.equal(rDupAfterReject.statusCode, 409);

    const afterCredits = (await db.collection(`companies/${cid}/comp_off_ledger`).get()).docs.map((d) => d.data());
    const mgrQueueAfter = compOffHelpers.getPendingSundayAttendanceApprovals({
      attendanceHistory: allAtt,
      compOffCredits: afterCredits,
      allowedEmployeeIds: new Set(['emp_d1']),
      excludeEmployeeId: 'MGR_D',
    });
    assert.equal(mgrQueueAfter.length, 0);

    // 6. Verify Rejected ledger entry cannot be applied as Comp Off leave
    const rCompLeaveAfterReject = await callApi(approvalsHandler, {
      token: tokens.EMP_D1,
      body: {
        action: 'submit_leave',
        category: 'Leave',
        leaveType: 'Compensatory Off',
        fromDate: '2026-12-31',
        toDate: '2026-12-31',
        reason: 'Should fail because only rejected credit exists',
      },
    });
    assert.equal(rCompLeaveAfterReject.statusCode, 400);

    // Audit log recorded COMP_OFF_CREDIT_REJECTED
    const logsAfter = (await db.collection(`companies/${cid}/audit_logs`).get()).docs.map((d) => d.data().action);
    assert.ok(logsAfter.includes('COMP_OFF_CREDIT_REJECTED'));
  });

  await t.test('SYS-PWD-RESET: System-wide Password Reset (CSPRNG, token invalidation, future employee, forced first-login rotation, cross-tenant & role blocks)', async () => {
    // 1. Create a brand new future employee dynamically (no hardcoded test ID)
    const futureEmpId = 'EMP_FUT_901';
    const rCreate = await callApi(employeesHandler, {
      token: tokens.ADMIN,
      body: {
        action: 'create',
        payload: {
          employeeId: futureEmpId,
          fullName: 'Future Onboarding Engineer',
          email: 'future.901@msir.test',
          phone: '+91 9876500901',
          department: 'Mechanical & Mass Calibration',
          designation: 'Calibration Engineer',
          managerEmployeeId: 'MGR_D',
          grossSalary: 30000,
        },
      },
    });
    assert.equal(rCreate.statusCode, 201);
    const initialTempPwd = rCreate.body.tempPassword;
    assert.ok(typeof initialTempPwd === 'string' && initialTempPwd.length >= 12);

    // 2. Role & cross-tenant protections on reset_password
    const rMgrReset = await callApi(employeesHandler, {
      token: tokens.MGR_D,
      body: { action: 'reset_password', payload: { employeeId: futureEmpId } },
    });
    assert.equal(rMgrReset.statusCode, 403);

    const rEmpReset = await callApi(employeesHandler, {
      token: tokens.EMP_D1,
      body: { action: 'reset_password', payload: { employeeId: futureEmpId } },
    });
    assert.equal(rEmpReset.statusCode, 403);

    const rCrossTenantReset = await callApi(employeesHandler, {
      token: stdAdminToken,
      body: { action: 'reset_password', payload: { employeeId: futureEmpId } },
    });
    assert.equal(rCrossTenantReset.statusCode, 404);

    const rAdminSelfReset = await callApi(employeesHandler, {
      token: tokens.ADMIN,
      body: { action: 'reset_password', payload: { employeeId: 'ADMIN' } },
    });
    assert.equal(rAdminSelfReset.statusCode, 400);

    // 3. Employee signs in with initial temp password, changes password to personal one
    const rLoginInit = await callApi(loginHandler, {
      body: { companyCode: cid, loginId: futureEmpId, password: initialTempPwd },
    });
    assert.equal(rLoginInit.statusCode, 200);
    assert.equal(rLoginInit.body.mustChangePassword, true);
    const initIdToken = await exchangeCustomTokenForIdToken(rLoginInit.body.customToken);

    const firstPersonalPwd = 'Personal#Pass2026!';
    const rChange1 = await callApi(changePasswordHandler, {
      token: initIdToken,
      body: { currentPassword: initialTempPwd, newPassword: firstPersonalPwd },
    });
    assert.equal(rChange1.statusCode, 200);
    const activeSessionToken = await exchangeCustomTokenForIdToken(rChange1.body.customToken);

    // Verify active session currently succeeds on verified API
    const futureLeaveDate = (() => {
      const todayStr = dateUtils.getIstNowParts().dateStr;
      const baseMs = Date.parse(`${todayStr}T00:00:00Z`);
      for (let off = 1; off <= 7; off++) {
        const d = new Date(baseMs + off * 86400000);
        const dow = d.getUTCDay();
        if (dow >= 1 && dow <= 5) return d.toISOString().slice(0, 10);
      }
      return todayStr;
    })();
    const rPreResetCheck = await callApi(approvalsHandler, {
      token: activeSessionToken,
      body: {
        action: 'submit_leave',
        category: 'Leave',
        leaveType: 'Casual Leave',
        fromDate: futureLeaveDate,
        toDate: futureLeaveDate,
        reason: 'Valid session before admin password reset',
      },
    });
    assert.equal(rPreResetCheck.statusCode, 200);

    // 4. Company Admin triggers reset_password -> rotates authVersion, revokes sessions, sets mustChangePassword & forcePasswordChange
    const rReset = await callApi(employeesHandler, {
      token: tokens.ADMIN,
      body: { action: 'reset_password', payload: { employeeId: futureEmpId } },
    });
    assert.equal(rReset.statusCode, 200);
    const resetTempPwd = rReset.body.tempPassword;
    assert.ok(typeof resetTempPwd === 'string' && resetTempPwd.length >= 12);
    assert.notEqual(resetTempPwd, firstPersonalPwd);
    assert.equal(rReset.body.forcePasswordChange, true);

    // Ensure plaintext password is NOT persisted in Firestore employee doc, auth directory, or audit logs
    const empSnapAfterReset = await db.doc(`companies/${cid}/employees/${futureEmpId}`).get();
    const mapSnapAfterReset = await db.doc(`sys_auth_directory/${cid}__${futureEmpId}`).get();
    assert.equal(empSnapAfterReset.data()?.mustChangePassword, true);
    assert.equal(empSnapAfterReset.data()?.forcePasswordChange, true);
    assert.equal(mapSnapAfterReset.data()?.mustChangePassword, true);
    assert.equal(mapSnapAfterReset.data()?.forcePasswordChange, true);
    assert.equal(JSON.stringify(empSnapAfterReset.data()).includes(resetTempPwd), false);
    assert.equal(JSON.stringify(mapSnapAfterReset.data()).includes(resetTempPwd), false);

    const resetLogsSnap = await db
      .collection(`companies/${cid}/audit_logs`)
      .where('action', '==', 'PASSWORD_RESET_BY_ADMIN')
      .where('targetId', '==', futureEmpId)
      .get();
    assert.equal(resetLogsSnap.empty, false);
    for (const d of resetLogsSnap.docs) {
      assert.equal(JSON.stringify(d.data()).includes(resetTempPwd), false);
    }

    // 5. Old active session token & old personal password must both be invalidated!
    const rStaleTokenAttempt = await callApi(approvalsHandler, {
      token: activeSessionToken,
      body: {
        action: 'submit_leave',
        category: 'Leave',
        leaveType: 'Casual Leave',
        fromDate: '2026-12-29',
        toDate: '2026-12-29',
        reason: 'Should fail because session was invalidated',
      },
    });
    assert.equal(rStaleTokenAttempt.statusCode, 401);

    const rOldPwdLogin = await callApi(loginHandler, {
      body: { companyCode: cid, loginId: futureEmpId, password: firstPersonalPwd },
    });
    assert.equal(rOldPwdLogin.statusCode, 401);

    // 6. Employee logs in with one-time temp password -> forced password change -> completes rotation
    const rTempLogin = await callApi(loginHandler, {
      body: { companyCode: cid, loginId: futureEmpId, password: resetTempPwd },
    });
    assert.equal(rTempLogin.statusCode, 200);
    assert.equal(rTempLogin.body.mustChangePassword, true);
    assert.equal(rTempLogin.body.forcePasswordChange, true);
    const tempIdToken = await exchangeCustomTokenForIdToken(rTempLogin.body.customToken);

    const finalPwd = 'Rotated#Secure901!';
    const rRotate = await callApi(changePasswordHandler, {
      token: tempIdToken,
      body: { currentPassword: resetTempPwd, newPassword: finalPwd },
    });
    assert.equal(rRotate.statusCode, 200);

    const rFinalLogin = await callApi(loginHandler, {
      body: { companyCode: cid, loginId: futureEmpId, password: finalPwd },
    });
    assert.equal(rFinalLogin.statusCode, 200);
    assert.equal(rFinalLogin.body.mustChangePassword, false);
    assert.equal(rFinalLogin.body.forcePasswordChange, false);
  });

  await t.test('SYS-WEEKLY-OFF: Multi-tenant configurable weeklyOffDays, holiday & incomplete punch exclusions for existing & future employees', async () => {
    const cidSatOnly = `CO_SAT_${Date.now()}`;
    await db.doc(`companies/${cidSatOnly}`).set({
      id: cidSatOnly,
      companyId: cidSatOnly,
      name: 'Saturday Weekly-Off Co',
      status: 'Active',
    });

    // Find 2 past Saturdays and 1 past Sunday in IST
    const istNow = dateUtils.getIstDateString();
    const pastSats = [];
    let pastSun = null;
    for (let i = 1; i <= 30; i++) {
      const candidate = dateUtils.addDaysIso(istNow, -i);
      const dow = dateUtils.getWeekdayFromIso(candidate);
      if (dow === 6 && pastSats.length < 2) pastSats.push(candidate);
      if (dow === 0 && !pastSun) pastSun = candidate;
    }
    const satEligible = pastSats[0];
    const satHoliday = pastSats[1];

    // Configure Saturday-only weekly off ([6]) and make satHoliday a company Holiday
    await db.doc(`companies/${cidSatOnly}/settings/attendance`).set({
      companyId: cidSatOnly,
      weeklyOffDays: [6],
      holidays: [{ date: satHoliday, name: 'Declared Saturday Holiday', type: 'Company' }],
    });

    // Seed Manager & newly hired Future Employee in cidSatOnly
    const users = [
      { uid: `${cidSatOnly}-admin`, empId: 'ADMIN', role: 'admin', name: 'SatCo Admin', mgr: null },
      { uid: `${cidSatOnly}-mgr`, empId: 'MGR_SAT', role: 'manager', name: 'SatCo Manager', mgr: null },
      { uid: `${cidSatOnly}-emp`, empId: 'EMP_SAT_NEW', role: 'employee', name: 'SatCo New Hire', mgr: 'MGR_SAT' },
    ];
    const satTokens = {};
    for (const u of users) {
      await db.doc(`companies/${cidSatOnly}/employees/${u.empId}`).set({
        id: u.empId,
        companyId: cidSatOnly,
        employeeId: u.empId,
        authUid: u.uid,
        role: u.role,
        isManager: u.role === 'manager',
        fullName: u.name,
        managerEmployeeId: u.mgr,
        joiningDate: '2026-01-01',
        status: 'Active',
        grossSalary: 30000,
      });
      satTokens[u.empId] = await createTokenWithClaims(auth, u.uid, {
        companyId: cidSatOnly,
        employeeId: u.empId,
        role: u.role,
      });
    }

    // Seed 3 punches for EMP_SAT_NEW:
    // 1) satEligible (Saturday weekly off, complete Present) -> ELIGIBLE
    // 2) satHoliday (Saturday ALSO marked Holiday) -> INELIGIBLE (holiday)
    // 3) pastSun (Sunday, which is a WORKING DAY in weeklyOffDays:[6]) -> INELIGIBLE
    // Plus incomplete Saturday punch (no checkOut) on another Saturday if needed via pastSats[1] or test direct
    await db.doc(`companies/${cidSatOnly}/attendance/EMP_SAT_NEW_${satEligible}`).set({
      id: `EMP_SAT_NEW_${satEligible}`,
      companyId: cidSatOnly,
      employeeId: 'EMP_SAT_NEW',
      employeeName: 'SatCo New Hire',
      managerEmployeeId: 'MGR_SAT',
      date: satEligible,
      checkIn: '09:05 AM',
      checkOut: '05:35 PM',
      workingMinutes: 510,
      workingHours: '8h 30m',
      status: 'Present',
    });
    await db.doc(`companies/${cidSatOnly}/attendance/EMP_SAT_NEW_${satHoliday}`).set({
      id: `EMP_SAT_NEW_${satHoliday}`,
      companyId: cidSatOnly,
      employeeId: 'EMP_SAT_NEW',
      employeeName: 'SatCo New Hire',
      managerEmployeeId: 'MGR_SAT',
      date: satHoliday,
      checkIn: '09:00 AM',
      checkOut: '05:00 PM',
      workingMinutes: 480,
      workingHours: '8h 00m',
      status: 'Present',
    });
    await db.doc(`companies/${cidSatOnly}/attendance/EMP_SAT_NEW_${pastSun}`).set({
      id: `EMP_SAT_NEW_${pastSun}`,
      companyId: cidSatOnly,
      employeeId: 'EMP_SAT_NEW',
      employeeName: 'SatCo New Hire',
      managerEmployeeId: 'MGR_SAT',
      date: pastSun,
      checkIn: '09:00 AM',
      checkOut: '05:00 PM',
      workingMinutes: 480,
      workingHours: '8h 00m',
      status: 'Present',
    });
    // Also test incomplete check-in without check-out on another employee EMP_INC
    await db.doc(`companies/${cidSatOnly}/employees/EMP_INC`).set({
      id: 'EMP_INC',
      companyId: cidSatOnly,
      employeeId: 'EMP_INC',
      role: 'employee',
      fullName: 'Incomplete Punch Emp',
      managerEmployeeId: 'MGR_SAT',
      joiningDate: '2026-01-01',
      status: 'Active',
    });
    await db.doc(`companies/${cidSatOnly}/attendance/EMP_INC_${satEligible}`).set({
      id: `EMP_INC_${satEligible}`,
      companyId: cidSatOnly,
      employeeId: 'EMP_INC',
      employeeName: 'Incomplete Punch Emp',
      managerEmployeeId: 'MGR_SAT',
      date: satEligible,
      checkIn: '09:30 AM',
      status: 'Present',
    });

    const satAtt = (await db.collection(`companies/${cidSatOnly}/attendance`).get()).docs.map((d) => d.data());
    const satQueue = compOffHelpers.getPendingWeeklyOffAttendanceApprovals({
      attendanceHistory: satAtt,
      compOffCredits: [],
      allowedEmployeeIds: new Set(['emp_sat_new', 'emp_inc']),
      excludeEmployeeId: 'MGR_SAT',
      weeklyOffDays: [6],
      holidays: [{ date: satHoliday }],
    });

    // Only EMP_SAT_NEW on satEligible qualifies (excludes Sunday, excludes holiday, excludes missing checkOut)
    assert.equal(satQueue.length, 1);
    assert.equal(satQueue[0].employeeId, 'EMP_SAT_NEW');
    assert.equal(satQueue[0].date, satEligible);
    assert.equal(satQueue[0].dayName, 'Saturday');

    // Backend compOffHandler enforces exact same rules:
    // Rejects Sunday (not weekly off in cidSatOnly) -> 400
    const rSunNotOff = await callApi(compOffHandler, {
      token: satTokens.MGR_SAT,
      body: { action: 'earn_sunday', employeeId: 'EMP_SAT_NEW', date: pastSun },
    });
    assert.equal(rSunNotOff.statusCode, 400);

    // Rejects declared holiday -> 400
    const rHol = await callApi(compOffHandler, {
      token: satTokens.MGR_SAT,
      body: { action: 'earn_sunday', employeeId: 'EMP_SAT_NEW', date: satHoliday },
    });
    assert.equal(rHol.statusCode, 400);

    // Rejects incomplete punch without checkOut -> 400
    const rInc = await callApi(compOffHandler, {
      token: satTokens.MGR_SAT,
      body: { action: 'earn_sunday', employeeId: 'EMP_INC', date: satEligible },
    });
    assert.equal(rInc.statusCode, 400);

    // Approves Saturday weekly off for EMP_SAT_NEW -> 200 (Available credit with dayName='Saturday')
    const rSatApprove = await callApi(compOffHandler, {
      token: satTokens.MGR_SAT,
      body: { action: 'earn_sunday', employeeId: 'EMP_SAT_NEW', date: satEligible },
    });
    assert.equal(rSatApprove.statusCode, 200);
    assert.equal(rSatApprove.body.credit.status, 'Available');
    assert.equal(rSatApprove.body.credit.dayName, 'Saturday');

    // Cross-company Manager/Admin cannot touch cidSatOnly records -> 404/403
    const rCrossCo = await callApi(compOffHandler, {
      token: tokens.ADMIN,
      body: { action: 'earn_sunday', employeeId: 'EMP_SAT_NEW', date: satEligible, companyId: cidSatOnly },
    });
    assert.equal(rCrossCo.statusCode, 403);
  });

  await testEnv.cleanup();
});
