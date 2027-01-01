import test from 'node:test';
import assert from 'node:assert/strict';
import { initializeApp as initAdminApp, getApps } from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import { getFirestore as getAdminDb } from 'firebase-admin/firestore';
import jitiFactory from 'jiti';

const PROJECT_ID = 'attendancemsir';
const jiti = jitiFactory(import.meta.url, { interopDefault: true });

const unwrapDefault = (m) => (m && typeof m === 'object' && 'default' in m ? m.default : m);
const moneyEngine = jiti('../src/utils/moneyEngine.ts');
const compOffHelpers = jiti('../src/utils/compOffHelpers.ts');
const employeesHandler = unwrapDefault(jiti('../api/admin/employees.ts'));
const profileHandler = unwrapDefault(jiti('../api/auth/_profileUpdate.ts'));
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

function getCompletedMonthSundaysIst() {
  const ist = new Date(Date.now() + 330 * 60 * 1000);
  const prevMonthFirst = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth() - 1, 1));
  const y = prevMonthFirst.getUTCFullYear();
  const m0 = prevMonthFirst.getUTCMonth();
  const completedMonthKey = `${y}-${String(m0 + 1).padStart(2, '0')}`;
  const sundays = [];
  for (let d = 1; d <= 28; d++) {
    const dt = new Date(Date.UTC(y, m0, d));
    if (dt.getUTCDay() === 0) sundays.push(dt.toISOString().slice(0, 10));
  }
  return { completedMonthKey, sundays };
}

test('Phase 1D.2b Unit: Shared Employee Salary & Comp Off Dual-Read Helpers', () => {
  // Employee salary dual-read (legacy-only, paise-only, matched, mismatch, missing, corrupt)
  assert.equal(
    compOffHelpers.getEmployeeGrossSalaryPaise({ employeeId: 'E1', grossSalary: 30000.5 }),
    3000050
  );
  assert.equal(
    compOffHelpers.getEmployeeGrossSalaryPaise({ employeeId: 'E2', grossSalaryPaise: 3000050 }),
    3000050
  );

  const matchedDiagnostics = [];
  assert.equal(
    compOffHelpers.getEmployeeGrossSalaryPaise(
      { employeeId: 'E3', grossSalary: 30000.5, grossSalaryPaise: 3000050 },
      { onMismatch: (d) => matchedDiagnostics.push(d) }
    ),
    3000050
  );
  assert.equal(matchedDiagnostics.length, 0);

  const mismatchedEmp = { employeeId: 'E4', grossSalary: 25000, grossSalaryPaise: 3000050 };
  const mismatchLog = [];
  assert.equal(
    compOffHelpers.getEmployeeGrossSalaryPaise(mismatchedEmp, {
      suppressConsoleWarn: true,
      onMismatch: (d) => mismatchLog.push(d),
    }),
    3000050
  );
  assert.equal(mismatchLog.length, 1);
  assert.equal(mismatchLog[0].paiseValue, 3000050);
  assert.equal(mismatchLog[0].legacyAsPaise, 2500000);
  // Source object is never silently overwritten
  assert.equal(mismatchedEmp.grossSalary, 25000);
  assert.equal(mismatchedEmp.grossSalaryPaise, 3000050);

  assert.equal(compOffHelpers.getEmployeeGrossSalaryPaise({ employeeId: 'E5' }), undefined);
  assert.equal(
    compOffHelpers.getEmployeeGrossSalaryPaise(
      { employeeId: 'E6', grossSalaryPaise: 123.45 },
      { suppressConsoleWarn: true }
    ),
    undefined
  );

  // Comp Off credit paidAmount dual-read
  assert.equal(
    compOffHelpers.getCompOffCreditPaidPaise({ id: 'C1', paidAmount: 833.34 }),
    83334
  );
  assert.equal(
    compOffHelpers.getCompOffCreditPaidPaise({ id: 'C2', paidAmountPaise: 83334 }),
    83334
  );
  const creditMismatches = [];
  assert.equal(
    compOffHelpers.getCompOffCreditPaidPaise(
      { id: 'C3', paidAmount: 500, paidAmountPaise: 83334 },
      { suppressConsoleWarn: true, onMismatch: (d) => creditMismatches.push(d) }
    ),
    83334
  );
  assert.equal(creditMismatches.length, 1);

  // Comp Off payout dual-read (legacy-only vs paise-only vs mismatch)
  assert.deepEqual(
    compOffHelpers.getCompOffPayoutAmountsPaise({
      id: 'P1',
      grossSalary: 25000,
      perDayRate: 833.33,
      totalPayoutAmount: 1666.67,
    }),
    {
      grossSalaryPaise: 2500000,
      perDayRatePaise: 83333,
      totalPayoutPaise: 166667,
      perCreditPaiseList: [],
    }
  );
  assert.deepEqual(
    compOffHelpers.getCompOffPayoutAmountsPaise({
      id: 'P2',
      grossSalaryPaise: 3000000,
      perDayRatePaise: 100000,
      totalPayoutPaise: 200000,
      perCreditPaiseList: [100000, 100000],
    }),
    {
      grossSalaryPaise: 3000000,
      perDayRatePaise: 100000,
      totalPayoutPaise: 200000,
      perCreditPaiseList: [100000, 100000],
    }
  );
  const payoutMismatches = [];
  assert.deepEqual(
    compOffHelpers.getCompOffPayoutAmountsPaise(
      {
        id: 'P3',
        grossSalary: 10000,
        grossSalaryPaise: 3000000,
        perDayRate: 333.33,
        perDayRatePaise: 100000,
        totalPayoutAmount: 500,
        totalPayoutPaise: 100000,
        perCreditPaiseList: [100000],
      },
      { suppressConsoleWarn: true, onMismatch: (d) => payoutMismatches.push(d) }
    ),
    {
      grossSalaryPaise: 3000000,
      perDayRatePaise: 100000,
      totalPayoutPaise: 100000,
      perCreditPaiseList: [100000],
    }
  );
  assert.equal(payoutMismatches.length, 3);
  assert.equal(moneyEngine.MONEY_PRECISION_VERSION, 1);
});

test('Phase 1D.2b Emulator Regression: Employee Salary & Comp Off Integer-Paise Dual-Read/Dual-Write', async (t) => {
  if (!getApps().length) {
    initAdminApp({ projectId: PROJECT_ID });
  }
  const db = getAdminDb();
  const auth = getAdminAuth();
  const ist = getCurrentIstDateParts();
  const companyId = 'P1D2B_MAIN';

  for (const col of ['audit_logs', 'comp_off_ledger', 'comp_off_payouts', 'attendance', 'employees', 'leave_balances']) {
    const snap = await db.collection(`companies/${companyId}/${col}`).get();
    for (const d of snap.docs) {
      await d.ref.delete();
    }
  }
  const authDirSnap = await db.collection('sys_auth_directory').where('companyId', '==', companyId).get();
  for (const d of authDirSnap.docs) {
    await d.ref.delete();
  }

  async function upsertUser({
    employeeId,
    fullName,
    role,
    managerEmployeeId = null,
    grossSalary = undefined,
    grossSalaryPaise = undefined,
  }) {
    const email = `p1d2b.${employeeId.toLowerCase()}@auth.atenhr.invalid`;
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
      email: '',
      phone: '',
      shift: 'General Shift (09:00 AM - 05:30 PM)',
      geofenceEnabled: true,
      assignedGeofence: 'Science & Industrial Resources HQ',
      fieldWorkAuthorized: true,
      managerEmployeeId,
      authUid: userRec.uid,
      authVersion: 1,
      joiningDate: '2025-01-01',
      ...(grossSalary !== undefined ? { grossSalary } : {}),
      ...(grossSalaryPaise !== undefined ? { grossSalaryPaise } : {}),
      updatedAt: new Date().toISOString(),
    });
    const ct = await auth.createCustomToken(userRec.uid, { companyId, employeeId, role, authVersion: 1 });
    return exchangeCustomTokenForIdToken(ct);
  }

  await db.doc(`companies/${companyId}`).set({
    companyId,
    companyCode: companyId,
    companyName: 'Phase 1D2b Co',
    packageType: 'HRMS Standard',
    claimsEnabled: false,
    status: 'Active',
  });

  const adminToken = await upsertUser({ employeeId: 'ADMIN', fullName: 'P1D2B Admin', role: 'admin' });
  const mgrToken = await upsertUser({ employeeId: 'MGR7', fullName: 'Manager Seven', role: 'manager' });

  // Clean up any Auth accounts created previously via API for this test company
  for (const empCode of ['EMP701', 'EMP702', 'EMP703', 'EMP704', 'EMP705', 'EMP706', 'EMP707', 'EMP7B1', 'EMP7B2']) {
    const dirId = `${companyId}_${empCode}`;
    const existingMap = await db.doc(`sys_auth_directory/${dirId}`).get();
    if (existingMap.exists) {
      const uid = existingMap.data()?.authUid;
      if (uid) await auth.deleteUser(uid).catch(() => {});
      await existingMap.ref.delete();
    }
  }

  await t.test('Employee create/update/bulk_import dual-write & conflict validation + profile tamper block', async () => {
    // 1. Create with legacy rupee input (with paise precision) -> dual-writes both fields
    const cRupee = await callApi(employeesHandler, {
      token: adminToken,
      body: {
        action: 'create',
        payload: {
          employeeId: 'EMP701',
          fullName: 'Emp RupeeCreate',
          department: 'Metro',
          role: 'employee',
          managerEmployeeId: 'MGR7',
          grossSalary: 30000.5,
        },
      },
    });
    assert.equal(cRupee.statusCode, 201);
    assert.equal(cRupee.body.employee.grossSalary, 30000.5);
    assert.equal(cRupee.body.employee.grossSalaryPaise, 3000050);
    assert.equal(cRupee.body.employee.moneyPrecisionVersion, 1);

    const emp701Doc = (await db.doc(`companies/${companyId}/employees/EMP701`).get()).data();
    assert.equal(emp701Doc.grossSalary, 30000.5);
    assert.equal(emp701Doc.grossSalaryPaise, 3000050);
    assert.equal(emp701Doc.moneyPrecisionVersion, 1);

    // 2. Create with paise-only input -> dual-writes both fields cleanly
    const cPaiseOnly = await callApi(employeesHandler, {
      token: adminToken,
      body: {
        action: 'create',
        payload: {
          employeeId: 'EMP702',
          fullName: 'Emp PaiseCreate',
          department: 'Metro',
          role: 'employee',
          managerEmployeeId: 'MGR7',
          grossSalaryPaise: 4250075,
        },
      },
    });
    assert.equal(cPaiseOnly.statusCode, 201);
    assert.equal(cPaiseOnly.body.employee.grossSalary, 42500.75);
    assert.equal(cPaiseOnly.body.employee.grossSalaryPaise, 4250075);

    // 3. Reject conflicting dual inputs, clear-vs-set conflicts, >2 decimals, non-integer paise & negatives
    const rConflict = await callApi(employeesHandler, {
      token: adminToken,
      body: {
        action: 'create',
        payload: {
          employeeId: 'EMP7BAD',
          fullName: 'Emp Conflict',
          grossSalary: 30000,
          grossSalaryPaise: 3100000,
        },
      },
    });
    assert.equal(rConflict.statusCode, 400);
    assert.match(rConflict.body.error, /Conflicting/i);

    const rBadDec = await callApi(employeesHandler, {
      token: adminToken,
      body: {
        action: 'update',
        payload: { employeeId: 'EMP701', grossSalary: '30000.123' },
      },
    });
    assert.equal(rBadDec.statusCode, 400);
    assert.match(rBadDec.body.error, /decimal/i);

    const rFloatPaise = await callApi(employeesHandler, {
      token: adminToken,
      body: {
        action: 'update',
        payload: { employeeId: 'EMP701', grossSalaryPaise: 30000.5 },
      },
    });
    assert.equal(rFloatPaise.statusCode, 400);

    const rClearSetConflict = await callApi(employeesHandler, {
      token: adminToken,
      body: {
        action: 'update',
        payload: { employeeId: 'EMP701', grossSalary: null, grossSalaryPaise: 3000000 },
      },
    });
    assert.equal(rClearSetConflict.statusCode, 400);

    // 4. Updating non-salary field preserves legacy rupee-only doc untouched (no silent migration)
    await upsertUser({
      employeeId: 'EMP703',
      fullName: 'Emp LegacyPreserved',
      role: 'employee',
      managerEmployeeId: 'MGR7',
      grossSalary: 28000,
    });
    const uDeptOnly = await callApi(employeesHandler, {
      token: adminToken,
      body: {
        action: 'update',
        payload: { employeeId: 'EMP703', department: 'Calibration Lab' },
      },
    });
    assert.equal(uDeptOnly.statusCode, 200);
    const emp703AfterDept = (await db.doc(`companies/${companyId}/employees/EMP703`).get()).data();
    assert.equal(emp703AfterDept.grossSalary, 28000);
    assert.equal(emp703AfterDept.grossSalaryPaise, undefined);

    // 5. Updating via matching dual input updates both; clearing removes both cleanly
    const uSalaryDual = await callApi(employeesHandler, {
      token: adminToken,
      body: {
        action: 'update',
        payload: { employeeId: 'EMP701', grossSalary: 35000.25, grossSalaryPaise: 3500025 },
      },
    });
    assert.equal(uSalaryDual.statusCode, 200);
    assert.equal(uSalaryDual.body.employee.grossSalary, 35000.25);
    assert.equal(uSalaryDual.body.employee.grossSalaryPaise, 3500025);

    const uClear = await callApi(employeesHandler, {
      token: adminToken,
      body: {
        action: 'update',
        payload: { employeeId: 'EMP702', grossSalary: null, grossSalaryPaise: null },
      },
    });
    assert.equal(uClear.statusCode, 200);
    const emp702Cleared = (await db.doc(`companies/${companyId}/employees/EMP702`).get()).data();
    assert.equal(emp702Cleared.grossSalary, undefined);
    assert.equal(emp702Cleared.grossSalaryPaise, undefined);

    // 6. Bulk import dual-writes valid rows and rejects conflicting row cleanly
    const bRes = await callApi(employeesHandler, {
      token: adminToken,
      body: {
        action: 'bulk_import',
        employees: [
          { employeeId: 'EMP7B1', fullName: 'Bulk Good', role: 'employee', managerEmployeeId: 'MGR7', grossSalary: 22000.5 },
          { employeeId: 'EMP7B2', fullName: 'Bulk Bad', role: 'employee', managerEmployeeId: 'MGR7', grossSalary: 22000, grossSalaryPaise: 100 },
        ],
      },
    });
    assert.equal(bRes.statusCode, 200);
    assert.equal(bRes.body.created.length, 1);
    assert.equal(bRes.body.errors.length, 1);
    const empB1 = (await db.doc(`companies/${companyId}/employees/EMP7B1`).get()).data();
    assert.equal(empB1.grossSalary, 22000.5);
    assert.equal(empB1.grossSalaryPaise, 2200050);

    // 7. Employee cannot tamper with grossSalaryPaise or moneyPrecisionVersion via profile update API
    const emp701Token = await upsertUser({
      employeeId: 'EMP701',
      fullName: 'Emp RupeeCreate',
      role: 'employee',
      managerEmployeeId: 'MGR7',
      grossSalary: 35000.25,
      grossSalaryPaise: 3500025,
    });
    const rTamper = await callApi(profileHandler, {
      token: emp701Token,
      body: { grossSalaryPaise: 99999900 },
    });
    assert.equal(rTamper.statusCode, 403);
    const rTamperVer = await callApi(profileHandler, {
      token: emp701Token,
      body: { moneyPrecisionVersion: 99 },
    });
    assert.equal(rTamperVer.statusCode, 403);
  });

  await t.test('Comp Off Payout generation & ledger dual-write across legacy-only, paise-only, matching dual, mismatch & corrupt salary docs', async () => {
    const { completedMonthKey, sundays } = getCompletedMonthSundaysIst();
    const [sun1, sun2] = sundays;

    async function seedAndEarnSundays(employeeId, dates) {
      for (const d of dates) {
        await db.doc(`companies/${companyId}/attendance/${employeeId}_${d}`).set({
          id: `${employeeId}_${d}`,
          companyId,
          employeeId,
          date: d,
          status: 'Present',
          checkIn: '09:00 AM',
          checkOut: '05:30 PM',
          workingHours: '8h 30m',
        });
        const earnRes = await callApi(compOffHandler, {
          token: mgrToken,
          body: { action: 'earn_sunday', employeeId, date: d },
        });
        assert.equal(earnRes.statusCode, 200);
      }
    }

    // Case A: Legacy rupee-only salary (₹25,000, 2 credits -> aggregate 1666.67 / [83334, 83333])
    await upsertUser({
      employeeId: 'EMP704',
      fullName: 'Emp CompOff Legacy',
      role: 'employee',
      managerEmployeeId: 'MGR7',
      grossSalary: 25000,
    });
    await seedAndEarnSundays('EMP704', [sun1, sun2]);

    const payLegacy = await callApi(compOffHandler, {
      token: adminToken,
      body: { action: 'generate_payout', employeeId: 'EMP704', monthKey: completedMonthKey },
    });
    assert.equal(payLegacy.statusCode, 200);
    assert.equal(payLegacy.body.payout.grossSalary, 25000);
    assert.equal(payLegacy.body.payout.grossSalaryPaise, 2500000);
    assert.equal(payLegacy.body.payout.perDayRate, 833.33);
    assert.equal(payLegacy.body.payout.perDayRatePaise, 83333);
    assert.equal(payLegacy.body.payout.totalPayoutAmount, 1666.67);
    assert.equal(payLegacy.body.payout.totalPayoutPaise, 166667);
    assert.deepEqual(payLegacy.body.payout.perCreditPaiseList, [83334, 83333]);
    assert.equal(payLegacy.body.payout.moneyPrecisionVersion, 1);

    const credit1 = (await db.doc(`companies/${companyId}/comp_off_ledger/COMP_EARN_EMP704_${sun1}`).get()).data();
    const credit2 = (await db.doc(`companies/${companyId}/comp_off_ledger/COMP_EARN_EMP704_${sun2}`).get()).data();
    assert.equal(credit1.paidAmount, 833.34);
    assert.equal(credit1.paidAmountPaise, 83334);
    assert.equal(credit1.moneyPrecisionVersion, 1);
    assert.equal(credit2.paidAmount, 833.33);
    assert.equal(credit2.paidAmountPaise, 83333);
    assert.equal(credit2.moneyPrecisionVersion, 1);

    // Case B: Paise-only salary (grossSalaryPaise: 3000000, no grossSalary) -> ₹1,000.00
    await upsertUser({
      employeeId: 'EMP705',
      fullName: 'Emp CompOff PaiseOnly',
      role: 'employee',
      managerEmployeeId: 'MGR7',
      grossSalaryPaise: 3000000,
    });
    await seedAndEarnSundays('EMP705', [sun1]);

    const payPaiseOnly = await callApi(compOffHandler, {
      token: adminToken,
      body: { action: 'generate_payout', employeeId: 'EMP705', monthKey: completedMonthKey },
    });
    assert.equal(payPaiseOnly.statusCode, 200);
    assert.equal(payPaiseOnly.body.payout.grossSalary, 30000);
    assert.equal(payPaiseOnly.body.payout.grossSalaryPaise, 3000000);
    assert.equal(payPaiseOnly.body.payout.totalPayoutAmount, 1000);
    assert.equal(payPaiseOnly.body.payout.totalPayoutPaise, 100000);

    // Case C: Mismatched salary (authoritative grossSalaryPaise: 3000000, stale grossSalary: 18000)
    // Must compute payout from 3000000 (₹1,000.00), record mismatch diagnostic, and NOT overwrite source employee doc
    await upsertUser({
      employeeId: 'EMP706',
      fullName: 'Emp CompOff Mismatch',
      role: 'employee',
      managerEmployeeId: 'MGR7',
      grossSalary: 18000,
      grossSalaryPaise: 3000000,
    });
    await seedAndEarnSundays('EMP706', [sun1]);

    const payMismatch = await callApi(compOffHandler, {
      token: adminToken,
      body: { action: 'generate_payout', employeeId: 'EMP706', monthKey: completedMonthKey },
    });
    assert.equal(payMismatch.statusCode, 200);
    assert.equal(payMismatch.body.payout.grossSalaryPaise, 3000000);
    assert.equal(payMismatch.body.payout.totalPayoutPaise, 100000);
    assert.equal(payMismatch.body.payout.totalPayoutAmount, 1000);

    const emp706After = (await db.doc(`companies/${companyId}/employees/EMP706`).get()).data();
    assert.equal(emp706After.grossSalary, 18000);
    assert.equal(emp706After.grossSalaryPaise, 3000000);

    const auditSnap = await db
      .collection(`companies/${companyId}/audit_logs`)
      .where('targetId', '==', `COMP_PAY_${completedMonthKey}_EMP706`)
      .get();
    assert.equal(auditSnap.size, 1);
    const auditDetails = auditSnap.docs[0].data().details;
    assert.equal(Array.isArray(auditDetails.moneyMismatchDiagnostics), true);
    assert.equal(auditDetails.moneyMismatchDiagnostics[0].paiseValue, 3000000);
    assert.equal(auditDetails.moneyMismatchDiagnostics[0].legacyAsPaise, 1800000);
    assert.equal(auditDetails.moneyMismatchDiagnostics[0].deltaPaise, 1200000);

    // Case D: Corrupt salary doc fails closed with 400
    await upsertUser({
      employeeId: 'EMP707',
      fullName: 'Emp CompOff Corrupt',
      role: 'employee',
      managerEmployeeId: 'MGR7',
      grossSalary: 25000,
      grossSalaryPaise: 123.45,
    });
    await seedAndEarnSundays('EMP707', [sun1]);

    const payCorrupt = await callApi(compOffHandler, {
      token: adminToken,
      body: { action: 'generate_payout', employeeId: 'EMP707', monthKey: completedMonthKey },
    });
    assert.equal(payCorrupt.statusCode, 400);
    assert.match(payCorrupt.body.error, /invalid monthly grossSalary/i);
  });
});
