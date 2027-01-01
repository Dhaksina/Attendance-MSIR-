import test from 'node:test';
import assert from 'node:assert/strict';
import { initializeApp as initAdminApp, getApps } from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import { getFirestore as getAdminDb } from 'firebase-admin/firestore';
import jitiFactory from 'jiti';

const PROJECT_ID = 'attendancemsir';
const BUCKET_NAME = `${PROJECT_ID}.firebasestorage.app`;
const jiti = jitiFactory(import.meta.url, { interopDefault: true });

const unwrapDefault = (m) => (m && typeof m === 'object' && 'default' in m ? m.default : m);
const moneyEngine = jiti('../src/utils/moneyEngine.ts');
const claimsCurrency = jiti('../src/utils/claimsCurrency.ts');
const claimsValidation = jiti('../src/utils/claimsValidation.ts');
const claimsDefaults = jiti('../src/utils/claimsDefaults.ts');
const submitHandler = unwrapDefault(jiti('../api/claims/submit.ts'));
const reviewHandler = unwrapDefault(jiti('../api/claims/review.ts'));
const siteAllowanceHandler = unwrapDefault(jiti('../api/claims/_siteAllowance.ts'));
const compOffHandler = unwrapDefault(jiti('../api/attendance/comp-off.ts'));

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

function getPastThreeSundaysIst() {
  const ist = new Date(Date.now() + 330 * 60 * 1000);
  let cursor = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() - 1));
  const res = [];
  while (res.length < 3) {
    if (cursor.getUTCDay() === 0) {
      res.push(cursor.toISOString().slice(0, 10));
    }
    cursor = new Date(cursor.getTime() - 24 * 60 * 60 * 1000);
  }
  return res.reverse(); // Chronological order [oldest, mid, newest]
}

test('Phase 1D.1 Unit: Decimal-Safe Half-Up Money Engine, IEEE-754 Boundary Vectors & Comp Off Aggregate Allocation', () => {
  // Re-export parity
  assert.equal(claimsCurrency.toPaise, moneyEngine.toPaise);
  assert.equal(claimsCurrency.fromPaise, moneyEngine.fromPaise);
  assert.equal(claimsCurrency.allocateCompOffPayoutPaise, moneyEngine.allocateCompOffPayoutPaise);

  // Classic IEEE-754 float trap vectors where Math.round(x * 100) fails (1.005*100 = 100.49999999999999)
  assert.equal(moneyEngine.toPaise(1.005), 101);
  assert.equal(moneyEngine.toPaise('1.005'), 101);
  assert.equal(moneyEngine.toPaise(19.995), 2000);
  assert.equal(moneyEngine.toPaise(2.675), 268);
  assert.equal(moneyEngine.toPaise(100.005), 10001);
  assert.equal(moneyEngine.toPaise(0.1 + 0.2), 30);
  assert.equal(moneyEngine.toPaise(-1.005), -101);
  assert.equal(moneyEngine.toPaise('  123.455  '), 12346);
  assert.equal(moneyEngine.toPaise('1e-2'), 1);
  assert.equal(moneyEngine.toPaise('1.005e0'), 101);
  assert.equal(moneyEngine.toPaise('0.0049'), 0);
  assert.equal(moneyEngine.toPaise('0.005'), 1);
  assert.equal(moneyEngine.toPaise(-0), 0);
  assert.equal(moneyEngine.fromPaise(-0), 0);
  assert.equal(moneyEngine.toPaise(Number.NaN), 0);
  assert.equal(moneyEngine.toPaise(Number.POSITIVE_INFINITY), 0);

  // MONEY-EDGE-01: Extreme positive & negative exponents never throw RangeError / OOM
  assert.equal(moneyEngine.tryParseRupeesToPaise('1e999999999').ok, false);
  assert.equal(moneyEngine.toPaise('1e999999999'), 0);
  assert.equal(moneyEngine.tryParseRupeesToPaise('1e1000000').ok, false);
  assert.equal(moneyEngine.tryParseRupeesToPaise('1e21').ok, false);
  assert.deepEqual(moneyEngine.tryParseRupeesToPaise('1e-999999999'), { ok: true, paise: 0 });
  assert.deepEqual(moneyEngine.tryParseRupeesToPaise('-1e-999999'), { ok: true, paise: 0 });
  assert.equal(moneyEngine.toPaise('1e-999999999'), 0);

  // Maximum safe paise currency boundary (MAX_SINGLE_MONEY_PAISE = 10_000_000_000 = ₹100,000,000.00)
  assert.deepEqual(moneyEngine.tryParseRupeesToPaise('100000000.00'), {
    ok: true,
    paise: moneyEngine.MAX_SINGLE_MONEY_PAISE,
  });
  assert.deepEqual(moneyEngine.tryParseRupeesToPaise(100000000), {
    ok: true,
    paise: 10_000_000_000,
  });
  assert.equal(moneyEngine.tryParseRupeesToPaise('100000000.01').ok, false);
  assert.equal(moneyEngine.tryParseRupeesToPaise('-100000000.01').ok, false);
  assert.equal(moneyEngine.tryParseRupeesToPaise('9007199254740991').ok, false);
  assert.deepEqual(moneyEngine.tryParseRupeesToPaise('1e-2'), { ok: true, paise: 1 });
  assert.deepEqual(moneyEngine.tryParseRupeesToPaise('1.005e0'), { ok: true, paise: 101 });

  // Strict parser checks
  assert.equal(moneyEngine.tryParseRupeesToPaise('not-a-num').ok, false);
  assert.equal(moneyEngine.tryParseRupeesToPaise('').ok, false);
  assert.equal(moneyEngine.tryParseRupeesToPaise(Infinity).ok, false);
  assert.deepEqual(moneyEngine.tryParseRupeesToPaise('450.255'), { ok: true, paise: 45026 });

  // F1D-06 float accumulation eliminated
  assert.equal(moneyEngine.sumPaise([moneyEngine.toPaise(0.1), moneyEngine.toPaise(0.2)]), 30);
  assert.equal(moneyEngine.addINR(0.1, 0.2), 0.3);
  assert.equal(moneyEngine.formatPaiseAsINR(moneyEngine.sumPaise([moneyEngine.toPaise(0.1), moneyEngine.toPaise(0.2)])), '₹0.30');

  // Exact BigInt division Half-Up
  assert.equal(moneyEngine.dividePaiseHalfUp(15, 30), 1);
  assert.equal(moneyEngine.dividePaiseHalfUp(14, 30), 0);
  assert.equal(moneyEngine.dividePaiseHalfUp(-15, 30), -1);

  // Own-bike decimal-safe milli-km calculation
  assert.equal(moneyEngine.computeBikeExpensePaise(4, 12.5), 5000);
  assert.equal(moneyEngine.computeBikeExpensePaise(4.55, 2.505), 1140); // 455 * 2505 / 1000 = 1139.775 -> 1140
  assert.equal(moneyEngine.computeBikeExpensePaise(4.55, 1.005), 457); // 455 * 1005 / 1000 = 457.275 -> 457

  // Comp Off Aggregate Rounding + Deterministic Remainder Allocation:
  // ₹25,000 gross * 3 credits / 30 = 250,000 paise = ₹2,500.00 (no ₹0.01 loss vs per-credit 833.33 * 3)
  const alloc3 = moneyEngine.allocateCompOffPayoutPaise(2_500_000, 3);
  assert.equal(alloc3.totalPayoutPaise, 250_000);
  assert.equal(alloc3.nominalPerDayPaise, 83_333);
  assert.equal(alloc3.basePerCreditPaise, 83_333);
  assert.equal(alloc3.remainderPaise, 1);
  assert.deepEqual(alloc3.perCreditPaiseList, [83_334, 83_333, 83_333]);
  assert.equal(moneyEngine.sumPaise(alloc3.perCreditPaiseList), alloc3.totalPayoutPaise);

  // ₹25,000 gross * 2 credits / 30 = 166,666.666... -> Half-Up 166,667 paise (₹1,666.67)
  const alloc2 = moneyEngine.allocateCompOffPayoutPaise(2_500_000, 2);
  assert.equal(alloc2.totalPayoutPaise, 166_667);
  assert.deepEqual(alloc2.perCreditPaiseList, [83_334, 83_333]);
  assert.equal(moneyEngine.sumPaise(alloc2.perCreditPaiseList), alloc2.totalPayoutPaise);

  // ₹30,000 gross * 2 credits / 30 = 200,000 (0 remainder)
  const allocEven = moneyEngine.allocateCompOffPayoutPaise(3_000_000, 2);
  assert.equal(allocEven.totalPayoutPaise, 200_000);
  assert.equal(allocEven.remainderPaise, 0);
  assert.deepEqual(allocEven.perCreditPaiseList, [100_000, 100_000]);
});

test('Phase 1D.1 Emulator Regression: F1D-01 Audit Scale, F1D-02 SiteAllowance Sync, Bike Rate Precision & Comp Off Payout Allocation', async (t) => {
  if (getApps().length === 0) {
    initAdminApp({ projectId: PROJECT_ID, storageBucket: BUCKET_NAME });
  }
  const db = getAdminDb();
  const auth = getAdminAuth();
  const ist = getCurrentIstDateParts();
  const companyId = 'P1D1_MAIN';

  for (const col of ['claims', 'advances', 'claim_payments', 'site_allowance_runs', 'audit_logs', 'comp_off_ledger', 'comp_off_payouts', 'attendance']) {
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

  async function upsertUser({ employeeId, fullName, role, managerEmployeeId = null, grossSalary = undefined }) {
    const email = `p1d1.${employeeId.toLowerCase()}@auth.atenhr.invalid`;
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
      fieldWorkAuthorized: true,
      managerEmployeeId,
      authUid: userRec.uid,
      authVersion: 1,
      joiningDate: '2025-01-01',
      ...(grossSalary !== undefined ? { grossSalary } : {}),
      updatedAt: new Date().toISOString(),
    });
    const ct = await auth.createCustomToken(userRec.uid, { companyId, employeeId, role, authVersion: 1 });
    return exchangeCustomTokenForIdToken(ct);
  }

  await db.doc(`companies/${companyId}`).set({
    companyId,
    companyCode: companyId,
    companyName: 'Phase 1D1 Co',
    packageType: 'HRMS + Claims',
    claimsEnabled: true,
    status: 'Active',
  });

  const baseSettings = claimsDefaults.buildDefaultClaimsSettings(companyId);
  await db.doc(`companies/${companyId}/claims_settings/config`).set({
    ...baseSettings,
    ownBikeRatePerKm: 4.55,
    submissionDeadlineDay: 31,
    employeeSiteAllowance: {
      EMP602: {
        employeeId: 'EMP602',
        enabled: true,
        dailyRate: 50,
      },
    },
  });

  const adminToken = await upsertUser({ employeeId: 'ADMIN', fullName: 'P1D1 Admin', role: 'admin' });
  const mgrToken = await upsertUser({ employeeId: 'MGR6', fullName: 'Manager Six', role: 'manager' });
  const emp1Token = await upsertUser({ employeeId: 'EMP601', fullName: 'Emp AuditScale', role: 'employee', managerEmployeeId: 'MGR6' });
  const emp2Token = await upsertUser({ employeeId: 'EMP602', fullName: 'Emp SiteSync', role: 'employee', managerEmployeeId: 'MGR6' });
  await upsertUser({ employeeId: 'EMP603', fullName: 'Emp CompOffAgg', role: 'employee', managerEmployeeId: 'MGR6', grossSalary: 25000 });

  await t.test('F1D-01 & Bike Precision: Review audit_logs preserves rupee scale (no /100 bug) & decimal bike km parity', async () => {
    const claimId = `${companyId}_EMP601_${ist.monthKey}`;
    // Bike 2.505 km @ 4.55 = 11.40 + Meals 300 = 311.40 total
    const sub = await callApi(submitHandler, {
      token: emp1Token,
      body: {
        action: 'submit',
        claimMonthKey: ist.monthKey,
        visits: [
          {
            id: 'V1',
            customerName: 'Ansell',
            siteLocation: 'Chromepet',
            travelScope: 'Local',
            startDate: ist.dateStr,
            endDate: ist.dateStr,
            expenses: [
              {
                id: 'E_BIKE',
                date: ist.dateStr,
                category: 'own_bike',
                travelScope: 'Local',
                description: 'Client bike visit',
                kilometres: 2.505,
                claimedAmount: 0,
                paymentSource: 'personal',
                receipts: [],
              },
              {
                id: 'E_MEAL',
                date: ist.dateStr,
                category: 'meals',
                travelScope: 'Local',
                description: 'Lunch',
                claimedAmount: 300,
                paymentSource: 'personal',
                receipts: [],
              },
            ],
          },
        ],
      },
    });
    assert.equal(sub.statusCode, 200, JSON.stringify(sub.body));
    assert.equal(sub.body.claim.visits[0].expenses[0].claimedAmount, 11.4);
    assert.equal(sub.body.claim.totalClaimed, 311.4);

    // Client claimsValidation yields exact same ₹11.40
    const clientEval = claimsValidation.evaluateClaimRulesAndTotals(
      sub.body.claim.visits,
      'Engineer',
      { ...baseSettings, ownBikeRatePerKm: 4.55 }
    );
    assert.equal(clientEval.totalClaimed, 311.4);

    await callApi(reviewHandler, { token: mgrToken, body: { claimId, action: 'manager_approve', comments: 'OK' } });
    const app = await callApi(reviewHandler, { token: adminToken, body: { claimId, action: 'admin_approve' } });
    assert.equal(app.statusCode, 200);
    assert.equal(app.body.claim.totalApproved, 311.4);

    // Edit downward from ₹311.40 -> ₹250.00 (E_MEAL 300 -> 238.60)
    const editRes = await callApi(reviewHandler, {
      token: adminToken,
      body: {
        claimId,
        action: 'admin_edit',
        reductionReason: 'Capped meal allowance',
        expenseEdits: [{ expenseId: 'E_MEAL', approvedAmount: 238.6 }],
      },
    });
    assert.equal(editRes.statusCode, 200);
    assert.equal(editRes.body.claim.totalApproved, 250);

    // Verify F1D-01 fix in company audit_logs: before.totalApproved MUST be 311.4 (not 3.11!)
    const auditSnap = await db
      .collection(`companies/${companyId}/audit_logs`)
      .where('action', '==', 'CLAIM_ADMIN_EDIT')
      .where('targetId', '==', claimId)
      .get();
    assert.equal(auditSnap.docs.length, 1);
    const logData = auditSnap.docs[0].data();
    assert.equal(logData.before.totalApproved, 311.4);
    assert.equal(logData.after.totalApproved, 250);
  });

  await t.test('F1D-02: Site Allowance generate, adjust & reject synchronize totalClaimed, advanceApproved, grossApproved & totalApproved', async () => {
    // Seed 2 onsite working weekdays strictly <= ist.dateStr; if current month has < 2 (e.g. 1st of month), use previous completed month
    const getWeekdaysInMonth = (monthKey) => {
      const [yy, mm] = monthKey.split('-').map(Number);
      const dates = [];
      for (let day = 1; day <= 28 && dates.length < 2; day++) {
        const ds = `${monthKey}-${String(day).padStart(2, '0')}`;
        if (ds > ist.dateStr) break;
        const dow = new Date(Date.UTC(yy, mm - 1, day)).getUTCDay();
        if (dow >= 1 && dow <= 5) dates.push(ds);
      }
      return dates;
    };
    const [curY, curM] = ist.monthKey.split('-').map(Number);
    const prevDate = new Date(Date.UTC(curY, curM - 2, 1));
    const prevMonthKey = `${prevDate.getUTCFullYear()}-${String(prevDate.getUTCMonth() + 1).padStart(2, '0')}`;
    let targetMonthKey = ist.monthKey;
    let onsiteDates = getWeekdaysInMonth(targetMonthKey);
    if (onsiteDates.length < 2) {
      targetMonthKey = prevMonthKey;
      onsiteDates = getWeekdaysInMonth(targetMonthKey);
    }
    const claimId = `${companyId}_EMP602_${targetMonthKey}`;
    assert.equal(onsiteDates.length, 2, 'Expected at least 2 past/today weekdays in target month');

    for (const d of onsiteDates) {
      await db.doc(`companies/${companyId}/attendance/EMP602_${d}`).set({
        id: `EMP602_${d}`,
        companyId,
        employeeId: 'EMP602',
        date: d,
        status: 'Present',
        locationData: { locationType: 'Client On-Site', policyCompliant: true },
        onsiteApproved: true,
      });
    }

    const sub = await callApi(submitHandler, {
      token: emp2Token,
      body: {
        action: 'submit',
        claimMonthKey: targetMonthKey,
        visits: [
          {
            id: 'V1',
            customerName: 'Hyundai',
            siteLocation: 'Sriperumbudur',
            travelScope: 'Local',
            startDate: onsiteDates[0],
            endDate: onsiteDates[0],
            expenses: [
              {
                id: 'E200',
                date: onsiteDates[0],
                category: 'meals',
                travelScope: 'Local',
                description: 'Site lunch',
                claimedAmount: 300,
                paymentSource: 'personal',
                receipts: [],
              },
            ],
          },
        ],
      },
    });
    assert.equal(sub.statusCode, 200);
    await callApi(reviewHandler, { token: mgrToken, body: { claimId, action: 'manager_approve', comments: 'OK' } });
    await callApi(reviewHandler, { token: adminToken, body: { claimId, action: 'admin_approve' } });

    // Generate site allowance: 2 days * ₹50 = ₹100 -> totalClaimed=400, grossApproved=400, totalApproved=400
    const gen = await callApi(siteAllowanceHandler, {
      token: adminToken,
      body: { action: 'generate', employeeId: 'EMP602', claimMonthKey: targetMonthKey },
    });
    assert.equal(gen.statusCode, 200);
    assert.equal(gen.body.claim.totalClaimed, 400);
    assert.equal(gen.body.claim.personalClaimed, 400);
    assert.equal(gen.body.claim.totalApproved, 400);
    assert.equal(gen.body.claim.grossApproved, 400);
    assert.equal(gen.body.claim.advanceApproved, 0);

    // Adjust site allowance ₹100 -> ₹75 -> personalClaimed=375, totalClaimed=400, grossApproved=375, totalApproved=375
    const adj = await callApi(siteAllowanceHandler, {
      token: adminToken,
      body: { action: 'adjust', claimId, approvedAmount: 75, reason: 'Half visit check' },
    });
    assert.equal(adj.statusCode, 200);
    assert.equal(adj.body.claim.totalClaimed, 400);
    assert.equal(adj.body.claim.personalClaimed, 375);
    assert.equal(adj.body.claim.totalApproved, 375);
    assert.equal(adj.body.claim.grossApproved, 375);
    assert.equal(adj.body.claim.advanceApproved, 0);
    assert.equal(adj.body.claim.outstandingPayable, 375);

    // Reject site allowance -> personalClaimed=300, totalClaimed=400, grossApproved=300, totalApproved=300
    const rej = await callApi(siteAllowanceHandler, {
      token: adminToken,
      body: { action: 'reject', claimId, reason: 'Meals covered by client' },
    });
    assert.equal(rej.statusCode, 200);
    assert.equal(rej.body.claim.totalClaimed, 400);
    assert.equal(rej.body.claim.personalClaimed, 300);
    assert.equal(rej.body.claim.totalApproved, 300);
    assert.equal(rej.body.claim.grossApproved, 300);
    assert.equal(rej.body.claim.outstandingPayable, 300);
  });

  await t.test('Comp Off Aggregate Rounding & Deterministic Remainder Allocation in Firestore (gross ₹25,000 × 3 credits)', async () => {
    const sundays = getPastThreeSundaysIst();
    const payoutMonthKey = sundays[2].slice(0, 7);

    for (const sun of sundays) {
      await db.doc(`companies/${companyId}/attendance/EMP603_${sun}`).set({
        id: `EMP603_${sun}`,
        companyId,
        employeeId: 'EMP603',
        date: sun,
        checkIn: '09:30 AM',
        checkOut: '05:30 PM',
        workingMinutes: 480,
        status: 'Present',
      });
      const earn = await callApi(compOffHandler, {
        token: adminToken,
        body: { action: 'earn_sunday', employeeId: 'EMP603', date: sun },
      });
      assert.equal(earn.statusCode, 200);
    }

    const payRes = await callApi(compOffHandler, {
      token: adminToken,
      body: { action: 'generate_payout', employeeId: 'EMP603', monthKey: payoutMonthKey },
    });
    assert.equal(payRes.statusCode, 200, JSON.stringify(payRes.body));
    // Aggregate (25000 * 3) / 30 = ₹2,500.00 exact (no ₹0.01 rounding loss)
    assert.equal(payRes.body.payout.totalPayoutAmount, 2500);
    assert.equal(payRes.body.payout.perDayRate, 833.33);
    assert.equal(payRes.body.payout.creditsPaidCount, 3);

    // Verify deterministic credit allocation: oldest credit receives +₹0.01 (₹833.34), next two receive ₹833.33
    const paidAmounts = [];
    for (const sun of sundays) {
      const c = (await db.doc(`companies/${companyId}/comp_off_ledger/COMP_EARN_EMP603_${sun}`).get()).data();
      paidAmounts.push(c.paidAmount);
    }
    assert.deepEqual(paidAmounts, [833.34, 833.33, 833.33]);
    assert.equal(moneyEngine.sumPaise(paidAmounts.map(moneyEngine.toPaise)), 250000);
  });
});
