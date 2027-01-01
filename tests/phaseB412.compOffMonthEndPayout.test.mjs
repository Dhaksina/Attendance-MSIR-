import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const {
  computeEligibleCompOffPayoutPreview,
  filterCompOffCreditsByMonth,
  filterCompOffPayoutsByMonth,
  filterCompOffRecordsByEmployee,
  getIndividualCompOffPayoutStatus,
  isMonthCompletedForCompOffPayout,
  summarizeCompOffCredits,
} = jiti('../src/utils/compOffHelpers.ts');
const compOffHandler = jiti('../api/attendance/comp-off.ts').default;
const { getAdminDb } = jiti('../api/_lib/firebaseAdmin.ts');

const hasIsolatedEmulator =
  process.env.FIRESTORE_EMULATOR_HOST === '127.0.0.1:38080' &&
  process.env.FIREBASE_AUTH_EMULATOR_HOST === '127.0.0.1:39099';

async function createAuthUserAndSignIn(email, password, claims) {
  const authBase = `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}`;
  const signUpRes = await fetch(`${authBase}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-api-key`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  const signUpData = await signUpRes.json();
  if (!signUpRes.ok) throw new Error(`signUp failed: ${JSON.stringify(signUpData)}`);

  const claimsRes = await fetch(`${authBase}/identitytoolkit.googleapis.com/v1/accounts:update?key=fake-api-key`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: 'Bearer owner' },
    body: JSON.stringify({
      localId: signUpData.localId,
      customAttributes: JSON.stringify(claims),
    }),
  });
  if (!claimsRes.ok) throw new Error(`customAttributes failed: ${await claimsRes.text()}`);

  const signInRes = await fetch(`${authBase}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake-api-key`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  const signInData = await signInRes.json();
  if (!signInRes.ok) throw new Error(`signIn failed: ${JSON.stringify(signInData)}`);
  return { uid: signUpData.localId, idToken: signInData.idToken };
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
  };
  await handler(req, res);
  return { statusCode, body: jsonBody };
}

test(
  'B4.12 Isolated Emulator: Completed-month payout rule, current/future rejection, Used exclusion, and idempotent reversal',
  { skip: !hasIsolatedEmulator ? 'Requires isolated emulator (38080/39099)' : false },
  async () => {
    const db = getAdminDb();

    const [adminUser, mgrUser, empUser, revaAdminUser] = await Promise.all([
      createAuthUserAndSignIn('admin@msir.local', 'TestPass#123', {
        companyId: 'MSIR',
        employeeId: 'ADMIN',
        role: 'admin',
      }),
      createAuthUserAndSignIn('emp41009@msir.local', 'TestPass#123', {
        companyId: 'MSIR',
        employeeId: 'EMP41009',
        role: 'manager',
      }),
      createAuthUserAndSignIn('emp41005@msir.local', 'TestPass#123', {
        companyId: 'MSIR',
        employeeId: 'EMP41005',
        role: 'employee',
      }),
      createAuthUserAndSignIn('admin@reva.local', 'TestPass#123', {
        companyId: 'REVA',
        employeeId: 'REVA_ADMIN',
        role: 'admin',
      }),
    ]);

    await Promise.all([
      db.doc('companies/MSIR/employees/ADMIN').set({
        employeeId: 'ADMIN',
        companyId: 'MSIR',
        fullName: 'MSIR Admin',
        role: 'admin',
        status: 'Active',
        authUid: adminUser.uid,
      }),
      db.doc('companies/MSIR/employees/EMP41009').set({
        employeeId: 'EMP41009',
        companyId: 'MSIR',
        fullName: 'Karthick K',
        role: 'manager',
        isManager: true,
        status: 'Active',
        authUid: mgrUser.uid,
      }),
      db.doc('companies/MSIR/employees/EMP41005').set({
        employeeId: 'EMP41005',
        companyId: 'MSIR',
        fullName: 'Sangeetha',
        role: 'employee',
        isManager: false,
        managerEmployeeId: 'EMP41009',
        joiningDate: '2026-09-01',
        status: 'Active',
        grossSalary: 30000,
        authUid: empUser.uid,
      }),
      db.doc('companies/REVA/employees/REVA_ADMIN').set({
        employeeId: 'REVA_ADMIN',
        companyId: 'REVA',
        fullName: 'Reva Admin',
        role: 'admin',
        status: 'Active',
        authUid: revaAdminUser.uid,
      }),
    ]);
    const istNow = new Date(Date.now() + 330 * 60 * 1000);
    const curY = istNow.getUTCFullYear();
    const curM0 = istNow.getUTCMonth();
    const fmtMonth = (y, m0) => {
      const dt = new Date(Date.UTC(y, m0, 1));
      return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`;
    };
    const sundaysInMonth = (monthKey) => {
      const [y, m] = monthKey.split('-').map(Number);
      const res = [];
      for (let d = 1; d <= 28; d++) {
        const dt = new Date(Date.UTC(y, m - 1, d));
        if (dt.getUTCDay() === 0) res.push(dt.toISOString().slice(0, 10));
      }
      return res;
    };
    const prevPrevMonthKey = fmtMonth(curY, curM0 - 2);
    const completedMonthKey = fmtMonth(curY, curM0 - 1);
    const currentMonthKey = fmtMonth(curY, curM0);
    const futureMonthKey = fmtMonth(curY, curM0 + 1);
    const octSun = sundaysInMonth(prevPrevMonthKey)[0];
    const [novSun1, novSun2] = sundaysInMonth(completedMonthKey);
    const decSun = sundaysInMonth(currentMonthKey)[0];
    const novUsedDate = `${completedMonthKey}-20`;

    await Promise.all([
      // Older month (prevPrevMonthKey): 1 Available -> must NEVER leak into completedMonthKey payout
      db.doc(`companies/MSIR/comp_off_ledger/COMP_EARN_EMP41005_${octSun}`).set({
        id: `COMP_EARN_EMP41005_${octSun}`,
        companyId: 'MSIR',
        employeeId: 'EMP41005',
        employeeName: 'Sangeetha',
        earnedDate: octSun,
        status: 'Available',
      }),
      // Completed month (completedMonthKey): 1 Available + 1 Used
      db.doc(`companies/MSIR/comp_off_ledger/COMP_EARN_EMP41005_${novSun1}`).set({
        id: `COMP_EARN_EMP41005_${novSun1}`,
        companyId: 'MSIR',
        employeeId: 'EMP41005',
        employeeName: 'Sangeetha',
        earnedDate: novSun1,
        status: 'Available',
      }),
      db.doc(`companies/MSIR/comp_off_ledger/COMP_EARN_EMP41005_${novSun2}`).set({
        id: `COMP_EARN_EMP41005_${novSun2}`,
        companyId: 'MSIR',
        employeeId: 'EMP41005',
        employeeName: 'Sangeetha',
        earnedDate: novSun2,
        usedLeaveRequestId: 'LR_NOV_USED',
        usedDate: novUsedDate,
        status: 'Used',
      }),
      // Current month (currentMonthKey): 1 Available -> must NOT be settled during currentMonthKey
      db.doc(`companies/MSIR/comp_off_ledger/COMP_EARN_EMP41005_${decSun}`).set({
        id: `COMP_EARN_EMP41005_${decSun}`,
        companyId: 'MSIR',
        employeeId: 'EMP41005',
        employeeName: 'Sangeetha',
        earnedDate: decSun,
        status: 'Available',
      }),
    ]);

    // 1. Current-month payout must be REJECTED (400)
    const curMonthRes = await callApi(compOffHandler, {
      token: adminUser.idToken,
      body: { action: 'generate_payout', employeeId: 'EMP41005', monthKey: currentMonthKey },
    });
    assert.equal(curMonthRes.statusCode, 400);
    assert.ok(String(curMonthRes.body.error).includes(`${futureMonthKey}-01`));

    // 2. Future-month payout must be REJECTED (400)
    const futureMonthRes = await callApi(compOffHandler, {
      token: adminUser.idToken,
      body: { action: 'generate_payout', employeeId: 'EMP41005', monthKey: futureMonthKey },
    });
    assert.equal(futureMonthRes.statusCode, 400);

    // 3. Role & tenant isolation checks on completed month
    const mgrAttempt = await callApi(compOffHandler, {
      token: mgrUser.idToken,
      body: { action: 'generate_payout', employeeId: 'EMP41005', monthKey: completedMonthKey },
    });
    assert.equal(mgrAttempt.statusCode, 403);

    const crossTenant = await callApi(compOffHandler, {
      token: revaAdminUser.idToken,
      body: { action: 'generate_payout', companyId: 'MSIR', employeeId: 'EMP41005', monthKey: completedMonthKey },
    });
    assert.equal(crossTenant.statusCode, 403);

    // 4. Previous completed month payout succeeds for Available novSun1 credit only (novSun2 Used excluded)
    const novPayout = await callApi(compOffHandler, {
      token: adminUser.idToken,
      body: { action: 'generate_payout', employeeId: 'EMP41005', monthKey: completedMonthKey },
    });
    assert.equal(novPayout.statusCode, 200);
    assert.equal(novPayout.body.payout.id, `COMP_PAY_${completedMonthKey}_EMP41005`);
    assert.equal(novPayout.body.payout.totalPayoutPaise, 100000);
    assert.equal(novPayout.body.payout.creditsPaidCount, 1);
    assert.deepEqual(novPayout.body.payout.creditIds, [`COMP_EARN_EMP41005_${novSun1}`]);
    // Confirm older-month credit was NOT swept into completedMonthKey payout
    const octAfterNovPayout = await db.doc(`companies/MSIR/comp_off_ledger/COMP_EARN_EMP41005_${octSun}`).get();
    assert.equal(octAfterNovPayout.data().status, 'Available');

    // Duplicate payout is blocked (409)
    const dupNov = await callApi(compOffHandler, {
      token: adminUser.idToken,
      body: { action: 'generate_payout', employeeId: 'EMP41005', monthKey: completedMonthKey },
    });
    assert.equal(dupNov.statusCode, 409);

    // 5. Reverse payout: restores novSun1 to Available, preserves novSun2 Used, marks payout Reversed, logs audit
    const revRes = await callApi(compOffHandler, {
      token: adminUser.idToken,
      body: {
        action: 'reverse_payout',
        payoutId: `COMP_PAY_${completedMonthKey}_EMP41005`,
        reason: 'Premature test payout reversal verification',
      },
    });
    assert.equal(revRes.statusCode, 200);
    assert.equal(revRes.body.payout.status, 'Reversed');
    assert.deepEqual(revRes.body.restoredCreditIds, [`COMP_EARN_EMP41005_${novSun1}`]);

    const [restoredNov08, preservedNov15, reversedPayoutSnap, reversalAuditSnap] = await Promise.all([
      db.doc(`companies/MSIR/comp_off_ledger/COMP_EARN_EMP41005_${novSun1}`).get(),
      db.doc(`companies/MSIR/comp_off_ledger/COMP_EARN_EMP41005_${novSun2}`).get(),
      db.doc(`companies/MSIR/comp_off_payouts/COMP_PAY_${completedMonthKey}_EMP41005`).get(),
      db.collection('companies/MSIR/audit_logs').where('action', '==', 'COMP_OFF_PAYOUT_REVERSED').get(),
    ]);
    assert.equal(restoredNov08.data().status, 'Available');
    assert.equal(restoredNov08.data().payoutId, undefined);
    assert.equal(preservedNov15.data().status, 'Used');
    assert.equal(reversedPayoutSnap.data().status, 'Reversed');
    assert.equal(reversalAuditSnap.size, 1);

    // 6. Reversal cannot be repeated (idempotency guard -> 409)
    const repeatRev = await callApi(compOffHandler, {
      token: adminUser.idToken,
      body: {
        action: 'reverse_payout',
        payoutId: `COMP_PAY_${completedMonthKey}_EMP41005`,
        reason: 'Duplicate reversal attempt',
      },
    });
    assert.equal(repeatRev.statusCode, 409);

    // 7. Reversed credit becomes eligible again and can be re-settled once without duplicate payment
    const reSettleRes = await callApi(compOffHandler, {
      token: adminUser.idToken,
      body: { action: 'generate_payout', employeeId: 'EMP41005', monthKey: completedMonthKey },
    });
    assert.equal(reSettleRes.statusCode, 200);
    assert.equal(reSettleRes.body.payout.totalPayoutPaise, 100000);
    assert.equal(reSettleRes.body.payout.status, 'Active');
  }
);

test('B4.12 Unit: Bulk/Individual month-end timing, strict employee filtering, and reversed payout eligibility', () => {
  assert.equal(isMonthCompletedForCompOffPayout('2026-11', '2026-12'), true);
  assert.equal(isMonthCompletedForCompOffPayout('2026-12', '2026-12'), false);
  assert.equal(isMonthCompletedForCompOffPayout('2027-01', '2026-12'), false);

  const employees = [
    { employeeId: 'ADMIN', fullName: 'Admin', role: 'admin', status: 'Active', grossSalary: 50000 },
    { employeeId: 'EMP41005', fullName: 'Sangeetha', role: 'employee', status: 'Active', grossSalary: 30000, department: 'Cal' },
    { employeeId: 'EMP41009', fullName: 'Karthick K', role: 'manager', status: 'Active', grossSalary: 45000, department: 'Ops' },
    { employeeId: 'EMP41010', fullName: 'Inactive User', role: 'employee', status: 'Inactive', grossSalary: 30000 },
    { employeeId: 'EMP41011', fullName: 'No Salary User', role: 'employee', status: 'Active' },
  ];
  const credits = [
    { id: 'C_NOV', employeeId: 'EMP41005', earnedDate: '2026-11-08', status: 'Available' },
    { id: 'C_DEC', employeeId: 'EMP41005', earnedDate: '2026-12-06', status: 'Available' },
    { id: 'C2', employeeId: 'EMP41005', earnedDate: '2026-12-13', status: 'Used', usedLeaveRequestId: 'LR1' },
    { id: 'C3', employeeId: 'EMP41010', earnedDate: '2026-11-08', status: 'Available' },
    { id: 'C4', employeeId: 'EMP41011', earnedDate: '2026-11-08', status: 'Available' },
  ];

  // Current month (2026-12) -> Bulk preview must return [] and Individual must return month_not_completed
  const decBulk = computeEligibleCompOffPayoutPreview({
    employees,
    compOffCredits: credits,
    compOffPayouts: [],
    monthKey: '2026-12',
    currentMonthKey: '2026-12',
  });
  assert.equal(decBulk.length, 0);

  const decIndividual = getIndividualCompOffPayoutStatus({
    employee: employees[1],
    compOffCredits: credits,
    compOffPayouts: [],
    monthKey: '2026-12',
    currentMonthKey: '2026-12',
  });
  assert.equal(decIndividual.state, 'month_not_completed');
  assert.equal(decIndividual.eligibleFromDate, '2027-01-01');

  // Completed month (2026-11) with a Reversed payout -> credit is eligible again
  const reversedPayouts = [
    { id: 'COMP_PAY_2026-11_EMP41005', employeeId: 'EMP41005', monthKey: '2026-11', totalPayoutPaise: 100000, status: 'Reversed' },
  ];
  const novBulk = computeEligibleCompOffPayoutPreview({
    employees,
    compOffCredits: credits,
    compOffPayouts: reversedPayouts,
    monthKey: '2026-11',
    currentMonthKey: '2026-12',
  });
  assert.deepEqual(novBulk.map((r) => r.employeeId), ['EMP41005', 'EMP41011']);
  assert.equal(novBulk[0].eligibleCreditCount, 1);
  assert.equal(novBulk[0].totalPayoutPaise, 100000);
  assert.equal(novBulk[0].alreadyPaidForMonth, false);

  const novIndividual = getIndividualCompOffPayoutStatus({
    employee: employees[1],
    compOffCredits: credits,
    compOffPayouts: reversedPayouts,
    monthKey: '2026-11',
    currentMonthKey: '2026-12',
  });
  assert.equal(novIndividual.state, 'eligible');
  assert.equal(novIndividual.previewRow.totalPayoutPaise, 100000);

  // Strict employee + month filtering & summary reconciliation (B2)
  assert.equal(filterCompOffRecordsByEmployee(credits, 'EMP41009').length, 0);
  assert.equal(filterCompOffRecordsByEmployee(credits, 'EMP41005').length, 3);
  const novCreditsOnly = filterCompOffCreditsByMonth(
    filterCompOffRecordsByEmployee(credits, 'EMP41005'),
    '2026-11'
  );
  assert.deepEqual(novCreditsOnly.map((c) => c.id), ['C_NOV']);
  assert.deepEqual(summarizeCompOffCredits(novCreditsOnly), {
    earned: 1,
    available: 1,
    used: 0,
    paidOut: 0,
    expired: 0,
    rejected: 0,
  });

  // November Available credit must be excluded when settling December (with currentMonthKey = 2027-01)
  const decBulkFromJan = computeEligibleCompOffPayoutPreview({
    employees,
    compOffCredits: credits,
    compOffPayouts: [],
    monthKey: '2026-12',
    currentMonthKey: '2027-01',
  });
  const sangeethaDec = decBulkFromJan.find((r) => r.employeeId === 'EMP41005');
  assert.deepEqual(sangeethaDec.eligibleCreditIds, ['C_DEC']);
  assert.equal(sangeethaDec.eligibleCreditCount, 1);

  // Payout history filtering preserves Reversed payouts in Selected Month and All Months
  const allMonthPayouts = [
    ...reversedPayouts,
    { id: 'COMP_PAY_2026-12_EMP41005', employeeId: 'EMP41005', monthKey: '2026-12', totalPayoutPaise: 100000, status: 'Reversed' },
  ];
  assert.equal(filterCompOffPayoutsByMonth(allMonthPayouts, '2026-11').length, 1);
  assert.equal(filterCompOffPayoutsByMonth(allMonthPayouts, '2026-12')[0].status, 'Reversed');
  assert.equal(filterCompOffPayoutsByMonth(allMonthPayouts, null).length, 2);

  // B3 & B4 wiring verification (full history auto-load, refresh preservation, stale state & async version guards)
  const ctxSrc = fs.readFileSync('src/context/AttendanceContext.tsx', 'utf8');
  assert.ok(ctxSrc.includes('hasLoadedFullCompOffHistoryRef.current'), 'refreshCompOffData must preserve full history');
  const pageSrc = fs.readFileSync('src/pages/AdminApprovalsPage.tsx', 'utf8');
  assert.ok(pageSrc.includes('loadHistoricalCompOffData()'), 'AdminApprovalsPage must auto-load historical Comp Off data');
  assert.ok(pageSrc.includes('payoutSelectionVersionRef.current += 1'), 'Month/employee/mode change must invalidate async selection version');
  assert.ok(pageSrc.includes('setPayoutResults([])'), 'Month/employee/mode change must clear stale payoutResults');
});
