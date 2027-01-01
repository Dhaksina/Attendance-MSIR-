import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { initializeApp as initAdminApp, getApps } from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import { getFirestore as getAdminDb } from 'firebase-admin/firestore';
import { getStorage as getAdminStorage } from 'firebase-admin/storage';
import { assertFails, initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, updateDoc } from 'firebase/firestore';
import jitiFactory from 'jiti';

const PROJECT_ID = 'attendancemsir';
const BUCKET_NAME = `${PROJECT_ID}.firebasestorage.app`;
const jiti = jitiFactory(import.meta.url, { interopDefault: true });

const unwrapDefault = (m) => (m && typeof m === 'object' && 'default' in m ? m.default : m);
const submitHandler = unwrapDefault(jiti('../api/claims/submit.ts'));
const claimsDefaults = jiti('../src/utils/claimsDefaults.ts');
const claimsValidation = jiti('../src/utils/claimsValidation.ts');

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
    prevMonthKey: mm === '01' ? `${yyyy - 1}-12` : `${yyyy}-${String(Number(mm) - 1).padStart(2, '0')}`,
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

test('Track C2 Unit: Same-day meal excess saturation avoids duplicate excess across multiple meal entries', () => {
  const settings = claimsDefaults.buildDefaultClaimsSettings('C2_UNIT');
  // Local meal cap for Calibration Engineer is ₹350/day
  const res = claimsValidation.evaluateClaimRulesAndTotals(
    [
      {
        id: 'V1',
        customerName: 'Ansell',
        siteLocation: 'Erode',
        travelScope: 'Local',
        startDate: '2026-12-05',
        endDate: '2026-12-05',
        expenses: [
          {
            id: 'M1',
            date: '2026-12-05',
            category: 'meals',
            travelScope: 'Local',
            description: 'Lunch',
            claimedAmount: 200,
            paymentSource: 'personal',
            receipts: [makeFakeReceipt('C2_UNIT', 'E1', 'CLM', 'M1')],
            isAboveCap: false,
            excessAmount: 0,
            status: 'Active',
          },
          {
            id: 'M2',
            date: '2026-12-05',
            category: 'meals',
            travelScope: 'Local',
            description: 'Dinner',
            claimedAmount: 250,
            paymentSource: 'personal',
            receipts: [makeFakeReceipt('C2_UNIT', 'E1', 'CLM', 'M2')],
            isAboveCap: false,
            excessAmount: 0,
            excessJustification: 'Late evening site commissioning dinner',
            status: 'Active',
          },
          {
            id: 'M3',
            date: '2026-12-05',
            category: 'meals',
            travelScope: 'Local',
            description: 'Tea & Snacks',
            claimedAmount: 50,
            paymentSource: 'advance',
            advanceId: 'ADV1',
            receipts: [],
            isAboveCap: false,
            excessAmount: 0,
            excessJustification: 'Team tea with customer shift',
            status: 'Active',
          },
        ],
      },
    ],
    'Calibration Engineer',
    settings
  );

  assert.equal(res.validationErrors.length, 0);
  assert.equal(res.totalClaimed, 500);
  const m1 = res.visits[0].expenses[0];
  const m2 = res.visits[0].expenses[1];
  const m3 = res.visits[0].expenses[2];

  assert.equal(m1.isAboveCap, false);
  assert.equal(m1.excessAmount, 0);
  assert.equal(m2.isAboveCap, true);
  assert.equal(m2.excessAmount, 100);
  assert.equal(m3.isAboveCap, true);
  assert.equal(m3.excessAmount, 50);

  // Total excess across all meals on 2026-12-05 must equal ₹500 - ₹350 = ₹150 (never ₹150 * 3!)
  const summedExcess = m1.excessAmount + m2.excessAmount + m3.excessAmount;
  assert.equal(summedExcess, 150);
});

test('Track C2 Integration (Emulator): Secure Claims submission, validation, Storage receipts, revisions & concurrency', async (t) => {
  if (getApps().length === 0) {
    initAdminApp({ projectId: PROJECT_ID, storageBucket: BUCKET_NAME });
  }
  const db = getAdminDb();
  const auth = getAdminAuth();
  const bucket = getAdminStorage().bucket(BUCKET_NAME);
  const ist = getCurrentIstDateParts();
  const futureDate = '2099-01-15';

  const fsHostPort = (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080').split(':');
  const testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: fs.readFileSync('firestore.rules', 'utf8'),
      host: fsHostPort[0],
      port: Number(fsHostPort[1] || 8080),
    },
  });

  // Clean up any leftover data in C2 test companies safely
  for (const cid of ['C2_MAIN', 'C2_OTHER', 'C2_STD']) {
    const colSnap = await db.collection(`companies/${cid}/claims`).get();
    for (const d of colSnap.docs) {
      const revs = await d.ref.collection('revisions').get();
      for (const r of revs.docs) await r.ref.delete();
      const logs = await d.ref.collection('audit_logs').get();
      for (const l of logs.docs) await l.ref.delete();
      await d.ref.delete();
    }
  }

  async function upsertUser(companyId, { employeeId, fullName, role, status = 'Active', managerEmployeeId = null, designation = 'Calibration Engineer' }) {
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
      designation,
      managerEmployeeId,
      status,
      updatedAt: new Date().toISOString(),
    });
    const ct = await auth.createCustomToken(userRec.uid, { companyId, employeeId, role, authVersion: 1 });
    return {
      uid: userRec.uid,
      token: await exchangeCustomTokenForIdToken(ct),
    };
  }

  await db.doc('companies/C2_MAIN').set({
    companyId: 'C2_MAIN',
    companyCode: 'C2_MAIN',
    companyName: 'C2 Main Corp',
    packageType: 'HRMS + Claims',
    claimsEnabled: true,
    status: 'Active',
  });
  await db.doc('companies/C2_MAIN/claims_settings/config').set({
    ...claimsDefaults.buildDefaultClaimsSettings('C2_MAIN'),
    categories: claimsDefaults.DEFAULT_EXPENSE_CATEGORIES.map((c) =>
      c.key === 'other_approved' ? { ...c, enabled: false } : { ...c }
    ),
    lateSubmissionExceptions: [
      {
        id: 'EXC_PREV',
        employeeId: 'E1',
        employeeName: 'Employee One',
        claimMonth: ist.prevMonthKey,
        extendedUntilDate: ist.dateStr,
        reason: 'Field audit extension',
        authorizedBy: 'ADMIN',
        authorizedAt: new Date().toISOString(),
      },
    ],
  });

  await db.doc('companies/C2_OTHER').set({
    companyId: 'C2_OTHER',
    companyCode: 'C2_OTHER',
    companyName: 'C2 Other Corp',
    packageType: 'HRMS + Claims',
    claimsEnabled: true,
    status: 'Active',
  });
  await db.doc('companies/C2_STD').set({
    companyId: 'C2_STD',
    companyCode: 'C2_STD',
    companyName: 'C2 Standard Corp',
    packageType: 'HRMS Standard',
    claimsEnabled: false,
    status: 'Active',
  });

  const e1 = await upsertUser('C2_MAIN', { employeeId: 'E1', fullName: 'Employee One', role: 'employee', managerEmployeeId: 'M1' });
  const e2 = await upsertUser('C2_MAIN', { employeeId: 'E2', fullName: 'Employee Two', role: 'employee', managerEmployeeId: 'M1' });
  await upsertUser('C2_MAIN', { employeeId: 'M1', fullName: 'Manager One', role: 'manager' });
  const eInactive = await upsertUser('C2_MAIN', { employeeId: 'E_INACT', fullName: 'Inactive User', role: 'employee', status: 'Inactive' });
  const otherUser = await upsertUser('C2_OTHER', { employeeId: 'E1', fullName: 'Other Tenant Emp', role: 'employee' });
  const stdUser = await upsertUser('C2_STD', { employeeId: 'E1', fullName: 'Standard Tenant Emp', role: 'employee' });

  // Advances: ADV_E1 belongs to E1, ADV_E2 belongs to E2, ADV_CLOSED is closed
  await db.doc('companies/C2_MAIN/advances/ADV_E1').set({
    id: 'ADV_E1',
    companyId: 'C2_MAIN',
    employeeId: 'E1',
    customerName: 'Ansell',
    siteLocation: 'Erode',
    issuedAmount: 5000,
    settlementStatus: 'Active',
  });
  await db.doc('companies/C2_MAIN/advances/ADV_E2').set({
    id: 'ADV_E2',
    companyId: 'C2_MAIN',
    employeeId: 'E2',
    customerName: 'TVS',
    siteLocation: 'Hosur',
    issuedAmount: 3000,
    settlementStatus: 'Active',
  });
  await db.doc('companies/C2_MAIN/advances/ADV_CLOSED').set({
    id: 'ADV_CLOSED',
    companyId: 'C2_MAIN',
    employeeId: 'E1',
    customerName: 'Hyundai',
    siteLocation: 'Chennai',
    issuedAmount: 2000,
    settlementStatus: 'Closed',
  });

  const claimIdE1 = `C2_MAIN_E1_${ist.monthKey}`;

  async function uploadValidReceiptToEmulator(companyId, empId, claimId, expId, filename = 'bill.pdf', mime = 'application/pdf') {
    const rec = makeFakeReceipt(companyId, empId, claimId, expId, filename, mime);
    await bucket.file(rec.storagePath).save(Buffer.from('%PDF-1.4 valid receipt binary'), {
      metadata: { contentType: mime },
    });
    return rec;
  }

  const validReceipt1 = await uploadValidReceiptToEmulator('C2_MAIN', 'E1', claimIdE1, 'EXP_BUS', 'bus.pdf');
  const validReceiptMeal = await uploadValidReceiptToEmulator('C2_MAIN', 'E1', claimIdE1, 'EXP_M2', 'meal.jpg', 'image/jpeg');
  const validReceiptOtherEmp = await uploadValidReceiptToEmulator('C2_MAIN', 'E2', `C2_MAIN_E2_${ist.monthKey}`, 'EXP_X', 'e2.pdf');

  await t.test('1. Unauthenticated submission returns 401', async () => {
    const res = await callApi(submitHandler, {
      body: { action: 'submit', claimMonthKey: ist.monthKey, visits: [] },
    });
    assert.equal(res.statusCode, 401);
  });

  await t.test('2. Inactive employee, claims-disabled company, cross-company & cross-employee spoofing rejected (403)', async () => {
    const resInactive = await callApi(submitHandler, {
      token: eInactive.token,
      body: { action: 'draft', claimMonthKey: ist.monthKey, visits: [] },
    });
    assert.equal(resInactive.statusCode, 403);

    const resStd = await callApi(submitHandler, {
      token: stdUser.token,
      body: { action: 'draft', claimMonthKey: ist.monthKey, visits: [] },
    });
    assert.equal(resStd.statusCode, 403);

    // Cross-company payload tampering by E1 in C2_MAIN targeting C2_OTHER
    const resCrossCo = await callApi(submitHandler, {
      token: e1.token,
      body: { action: 'draft', companyId: 'C2_OTHER', claimMonthKey: ist.monthKey, visits: [] },
    });
    assert.equal(resCrossCo.statusCode, 403);

    // Cross-employee spoofing (E2 tries to submit claim with employeeId: 'E1')
    const resOtherEmpBody = await callApi(submitHandler, {
      token: e2.token,
      body: { action: 'draft', employeeId: 'E1', claimMonthKey: ist.monthKey, visits: [] },
    });
    assert.equal(resOtherEmpBody.statusCode, 403);

    // E1 trying to use E2's Storage receipt path
    const resForeignReceipt = await callApi(submitHandler, {
      token: e1.token,
      body: {
        action: 'draft',
        claimMonthKey: ist.monthKey,
        visits: [
          {
            id: 'V1',
            customerName: 'Ansell',
            siteLocation: 'Erode',
            travelScope: 'Local',
            startDate: ist.dateStr,
            endDate: ist.dateStr,
            expenses: [
              {
                id: 'EXP_X',
                date: ist.dateStr,
                category: 'public_transport',
                travelScope: 'Local',
                claimedAmount: 100,
                paymentSource: 'personal',
                receipts: [validReceiptOtherEmp],
              },
            ],
          },
        ],
      },
    });
    assert.equal(resForeignReceipt.statusCode, 403);

    // C2_OTHER user submitting legitimately only writes inside C2_OTHER, never C2_MAIN
    const otherRec = await uploadValidReceiptToEmulator('C2_OTHER', 'E1', `C2_OTHER_E1_${ist.monthKey}`, 'EXP_O1');
    const resOtherOk = await callApi(submitHandler, {
      token: otherUser.token,
      body: {
        action: 'draft',
        claimMonthKey: ist.monthKey,
        visits: [
          {
            id: 'V1',
            customerName: 'ClientO',
            siteLocation: 'Chennai',
            travelScope: 'Local',
            startDate: ist.dateStr,
            endDate: ist.dateStr,
            expenses: [
              {
                id: 'EXP_O1',
                date: ist.dateStr,
                category: 'parking',
                travelScope: 'Local',
                claimedAmount: 40,
                paymentSource: 'personal',
                receipts: [otherRec],
              },
            ],
          },
        ],
      },
    });
    assert.equal(resOtherOk.statusCode, 200);
    assert.equal(resOtherOk.body.claim.companyId, 'C2_OTHER');
  });

  await t.test('3. Rejects invalid categories, disabled categories, bogus amounts, future dates, bad hotel dates & advance ownership abuse', async () => {
    // Manual site_allowance forbidden
    const rSite = await callApi(submitHandler, {
      token: e1.token,
      body: {
        action: 'submit',
        claimMonthKey: ist.monthKey,
        visits: [{
          id: 'V1', customerName: 'Ansell', siteLocation: 'Erode', travelScope: 'Local', startDate: ist.dateStr, endDate: ist.dateStr,
          expenses: [{ id: 'E1', date: ist.dateStr, category: 'site_allowance', travelScope: 'Local', claimedAmount: 50, paymentSource: 'personal', receipts: [] }],
        }],
      },
    });
    assert.equal(rSite.statusCode, 400);

    // Disabled category ('other_approved' disabled in C2_MAIN settings)
    const rDisabledCat = await callApi(submitHandler, {
      token: e1.token,
      body: {
        action: 'submit',
        claimMonthKey: ist.monthKey,
        visits: [{
          id: 'V1', customerName: 'Ansell', siteLocation: 'Erode', travelScope: 'Local', startDate: ist.dateStr, endDate: ist.dateStr,
          expenses: [{ id: 'EXP_BUS', date: ist.dateStr, category: 'other_approved', travelScope: 'Local', claimedAmount: 100, paymentSource: 'personal', receipts: [validReceipt1] }],
        }],
      },
    });
    assert.equal(rDisabledCat.statusCode, 400);

    // Invalid amount (-50) & petrol keywords
    const rNeg = await callApi(submitHandler, {
      token: e1.token,
      body: {
        action: 'submit',
        claimMonthKey: ist.monthKey,
        visits: [{
          id: 'V1', customerName: 'Ansell', siteLocation: 'Erode', travelScope: 'Local', startDate: ist.dateStr, endDate: ist.dateStr,
          expenses: [{ id: 'E1', date: ist.dateStr, category: 'parking', travelScope: 'Local', claimedAmount: -50, paymentSource: 'personal', receipts: [validReceipt1] }],
        }],
      },
    });
    assert.equal(rNeg.statusCode, 400);

    // Future expense date / future month
    const rFuture = await callApi(submitHandler, {
      token: e1.token,
      body: {
        action: 'submit',
        claimMonthKey: '2099-01',
        visits: [{
          id: 'V1', customerName: 'Ansell', siteLocation: 'Erode', travelScope: 'Local', startDate: futureDate, endDate: futureDate,
          expenses: [{ id: 'E1', date: futureDate, category: 'own_bike', travelScope: 'Local', kilometres: 10, paymentSource: 'personal', receipts: [] }],
        }],
      },
    });
    assert.equal(rFuture.statusCode, 400);

    // Hotel stay check-out before check-in
    const prevCheckOutDate = new Date(Date.parse(`${ist.dateStr}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
    const rHotel = await callApi(submitHandler, {
      token: e1.token,
      body: {
        action: 'submit',
        claimMonthKey: ist.monthKey,
        visits: [{
          id: 'V1', customerName: 'Ansell', siteLocation: 'Erode', travelScope: 'Outstation', startDate: `${ist.monthKey}-01`, endDate: ist.dateStr,
          expenses: [{
            id: 'EXP_BUS', date: ist.dateStr, category: 'lodge_hotel', travelScope: 'Outstation',
            stayCheckInDate: ist.dateStr, stayCheckOutDate: prevCheckOutDate,
            claimedAmount: 1500, paymentSource: 'personal', receipts: [validReceipt1],
          }],
        }],
      },
    });
    assert.equal(rHotel.statusCode, 400);

    // Advance belonging to E2 used by E1 -> 403
    const rAdvOther = await callApi(submitHandler, {
      token: e1.token,
      body: {
        action: 'draft',
        claimMonthKey: ist.monthKey,
        visits: [{
          id: 'V1', customerName: 'Ansell', siteLocation: 'Erode', travelScope: 'Local', startDate: ist.dateStr, endDate: ist.dateStr,
          expenses: [{ id: 'E1', date: ist.dateStr, category: 'own_bike', travelScope: 'Local', kilometres: 10, paymentSource: 'advance', advanceId: 'ADV_E2', receipts: [] }],
        }],
      },
    });
    assert.equal(rAdvOther.statusCode, 403);

    // Closed advance -> 400
    const rAdvClosed = await callApi(submitHandler, {
      token: e1.token,
      body: {
        action: 'draft',
        claimMonthKey: ist.monthKey,
        visits: [{
          id: 'V1', customerName: 'Ansell', siteLocation: 'Erode', travelScope: 'Local', startDate: ist.dateStr, endDate: ist.dateStr,
          expenses: [{ id: 'E1', date: ist.dateStr, category: 'own_bike', travelScope: 'Local', kilometres: 10, paymentSource: 'advance', advanceId: 'ADV_CLOSED', receipts: [] }],
        }],
      },
    });
    assert.equal(rAdvClosed.statusCode, 400);
  });

  await t.test('4. Rejects inline data: URLs & unverified / non-existent Storage attachment URLs', async () => {
    const rDataUrl = await callApi(submitHandler, {
      token: e1.token,
      body: {
        action: 'draft',
        claimMonthKey: ist.monthKey,
        visits: [{
          id: 'V1', customerName: 'Ansell', siteLocation: 'Erode', travelScope: 'Local', startDate: ist.dateStr, endDate: ist.dateStr,
          expenses: [{
            id: 'EXP_BUS', date: ist.dateStr, category: 'public_transport', travelScope: 'Local', claimedAmount: 100, paymentSource: 'personal',
            receipts: [{
              id: 'REC1', fileName: 'bill.png', fileType: 'image/png', fileSizeBytes: 120,
              storagePath: `companies/C2_MAIN/claims/E1/${claimIdE1}/EXP_BUS/bill.png`,
              downloadUrl: 'data:image/png;base64,iVBORw0KGgo=',
            }],
          }],
        }],
      },
    });
    assert.equal(rDataUrl.statusCode, 400);

    // External non-Firebase URL
    const rEvilUrl = await callApi(submitHandler, {
      token: e1.token,
      body: {
        action: 'draft',
        claimMonthKey: ist.monthKey,
        visits: [{
          id: 'V1', customerName: 'Ansell', siteLocation: 'Erode', travelScope: 'Local', startDate: ist.dateStr, endDate: ist.dateStr,
          expenses: [{
            id: 'EXP_BUS', date: ist.dateStr, category: 'public_transport', travelScope: 'Local', claimedAmount: 100, paymentSource: 'personal',
            receipts: [{
              id: 'REC2', fileName: 'bill.pdf', fileType: 'application/pdf', fileSizeBytes: 200,
              storagePath: `companies/C2_MAIN/claims/E1/${claimIdE1}/EXP_BUS/missing.pdf`,
              downloadUrl: 'https://evil.example/bill.pdf',
            }],
          }],
        }],
      },
    });
    assert.equal(rEvilUrl.statusCode, 400);

    // Valid Firebase URL format pointing to object that does NOT exist in Storage
    const ghostRec = makeFakeReceipt('C2_MAIN', 'E1', claimIdE1, 'EXP_GHOST', 'ghost.pdf');
    const rGhost = await callApi(submitHandler, {
      token: e1.token,
      body: {
        action: 'draft',
        claimMonthKey: ist.monthKey,
        visits: [{
          id: 'V1', customerName: 'Ansell', siteLocation: 'Erode', travelScope: 'Local', startDate: ist.dateStr, endDate: ist.dateStr,
          expenses: [{
            id: 'EXP_GHOST', date: ist.dateStr, category: 'public_transport', travelScope: 'Local', claimedAmount: 100, paymentSource: 'personal',
            receipts: [ghostRec],
          }],
        }],
      },
    });
    assert.equal(rGhost.statusCode, 400);
  });

  await t.test('5. Draft -> Submit -> Resubmit lifecycle, server paise recompute, non-duplicating meal excess, immutable revisions & audit logs', async () => {
    const buildPayloadVisits = (bikeKm = 12, extraMeals = true) => [
      {
        id: 'V1',
        customerName: 'Ansell India',
        siteLocation: 'Erode Plant',
        travelScope: 'Local',
        startDate: ist.dateStr,
        endDate: ist.dateStr,
        expenses: [
          {
            id: 'EXP_BUS',
            date: ist.dateStr,
            category: 'public_transport',
            travelScope: 'Local',
            description: 'Bus ticket to Erode',
            claimedAmount: 150,
            paymentSource: 'advance',
            advanceId: 'ADV_E1',
            receipts: [validReceipt1],
          },
          {
            id: 'EXP_BIKE',
            date: ist.dateStr,
            category: 'own_bike',
            travelScope: 'Local',
            description: 'Local bike commute',
            kilometres: bikeKm,
            claimedAmount: 99999, // Tampered browser amount MUST be ignored by server!
            paymentSource: 'personal',
            receipts: [],
          },
          ...(extraMeals
            ? [
                {
                  id: 'EXP_M1',
                  date: ist.dateStr,
                  category: 'meals',
                  travelScope: 'Local',
                  description: 'Lunch',
                  claimedAmount: 200,
                  paymentSource: 'personal',
                  receipts: [],
                },
                {
                  id: 'EXP_M2',
                  date: ist.dateStr,
                  category: 'meals',
                  travelScope: 'Local',
                  description: 'Dinner',
                  claimedAmount: 250,
                  paymentSource: 'personal',
                  receipts: [validReceiptMeal],
                  excessJustification: 'Late shift customer dinner',
                },
              ]
            : []),
        ],
      },
    ];

    // 5a. Save Draft
    const rDraft = await callApi(submitHandler, {
      token: e1.token,
      body: { action: 'draft', claimMonthKey: ist.monthKey, visits: buildPayloadVisits(10, true) },
    });
    assert.equal(rDraft.statusCode, 200);
    assert.equal(rDraft.body.claim.status, 'Draft');
    assert.equal(rDraft.body.claim.currentVersion, 0);
    // Server ignored tampered 99999 and computed 10 * 4 = 40; + 150 + 200 + 250 = 640
    assert.equal(rDraft.body.claim.totalClaimed, 640);
    assert.equal(rDraft.body.claim.advanceClaimed, 150);
    assert.equal(rDraft.body.claim.personalClaimed, 490);

    // Resubmit while still Draft MUST fail (409)
    const rBadResub = await callApi(submitHandler, {
      token: e1.token,
      body: { action: 'resubmit', claimMonthKey: ist.monthKey, visits: buildPayloadVisits(10, true) },
    });
    assert.equal(rBadResub.statusCode, 409);

    // 5b. Meal > ₹350 without receipt fails Submit (400)
    const rNoMealRec = await callApi(submitHandler, {
      token: e1.token,
      body: {
        action: 'submit',
        claimMonthKey: ist.monthKey,
        visits: [{
          id: 'V1', customerName: 'Ansell', siteLocation: 'Erode', travelScope: 'Local', startDate: ist.dateStr, endDate: ist.dateStr,
          expenses: [
            { id: 'EXP_M1', date: ist.dateStr, category: 'meals', travelScope: 'Local', description: 'Lunch', claimedAmount: 200, paymentSource: 'personal', receipts: [] },
            { id: 'EXP_M2', date: ist.dateStr, category: 'meals', travelScope: 'Local', description: 'Dinner', claimedAmount: 200, paymentSource: 'advance', advanceId: 'ADV_E1', receipts: [], excessJustification: 'Late dinner' },
          ],
        }],
      },
    });
    assert.equal(rNoMealRec.statusCode, 400);

    // 5c. Submit valid claim -> Submitted v1, revision v1 + audit_logs
    const rSubmit = await callApi(submitHandler, {
      token: e1.token,
      body: { action: 'submit', claimMonthKey: ist.monthKey, visits: buildPayloadVisits(12, true) },
    });
    assert.equal(rSubmit.statusCode, 200);
    assert.equal(rSubmit.body.claim.status, 'Submitted');
    assert.equal(rSubmit.body.claim.currentVersion, 1);
    assert.equal(rSubmit.body.claim.managerEmployeeId, 'M1');
    // 150 + (12*4 = 48) + 200 + 250 = 648
    assert.equal(rSubmit.body.claim.totalClaimed, 648);

    // Verify server meal excess on claim expenses is NOT duplicated: M1=0, M2=100
    const serverMeals = rSubmit.body.claim.visits[0].expenses.filter((x) => x.category === 'meals');
    assert.equal(serverMeals[0].excessAmount, 0);
    assert.equal(serverMeals[1].excessAmount, 100);

    // Second submit blocked (duplicate monthly claim prevention -> 409)
    const rDupSubmit = await callApi(submitHandler, {
      token: e1.token,
      body: { action: 'submit', claimMonthKey: ist.monthKey, visits: buildPayloadVisits(12, true) },
    });
    assert.equal(rDupSubmit.statusCode, 409);

    // Check revision v1 + audit logs persisted
    const rev1Snap = await db.doc(`companies/C2_MAIN/claims/${claimIdE1}/revisions/v1`).get();
    assert.equal(rev1Snap.exists, true);
    assert.equal(rev1Snap.data().snapshot.totalClaimed, 648);
    const logsSnap = await db.collection(`companies/C2_MAIN/claims/${claimIdE1}/audit_logs`).get();
    assert.ok(logsSnap.size >= 2);

    // Firestore security rules prevent employee client modification of revisions
    const empCtx = testEnv.authenticatedContext(e1.uid, { companyId: 'C2_MAIN', employeeId: 'E1', role: 'employee' });
    await assertFails(
      updateDoc(doc(empCtx.firestore(), `companies/C2_MAIN/claims/${claimIdE1}/revisions/v1`), {
        comments: 'Tampered comment',
      })
    );

    // 5d. Simulate Returned status -> Submit rejected (must use resubmit), Draft keeps Returned, Resubmit creates v2 while preserving v1!
    await db.doc(`companies/C2_MAIN/claims/${claimIdE1}`).update({
      status: 'Returned',
      managerDecision: {
        decision: 'Returned',
        actorId: 'M1',
        actorName: 'Manager One',
        actorRole: 'manager',
        comments: 'Update bike distance to 14 km',
        decidedAt: new Date().toISOString(),
      },
    });

    const rSubmitOnRet = await callApi(submitHandler, {
      token: e1.token,
      body: { action: 'submit', claimMonthKey: ist.monthKey, visits: buildPayloadVisits(14, true) },
    });
    assert.equal(rSubmitOnRet.statusCode, 409);

    const rDraftOnRet = await callApi(submitHandler, {
      token: e1.token,
      body: { action: 'draft', claimMonthKey: ist.monthKey, visits: buildPayloadVisits(14, true) },
    });
    assert.equal(rDraftOnRet.statusCode, 200);
    assert.equal(rDraftOnRet.body.claim.status, 'Returned');

    const rResubmit = await callApi(submitHandler, {
      token: e1.token,
      body: { action: 'resubmit', claimMonthKey: ist.monthKey, visits: buildPayloadVisits(14, true) },
    });
    assert.equal(rResubmit.statusCode, 200);
    assert.equal(rResubmit.body.claim.status, 'Submitted');
    assert.equal(rResubmit.body.claim.currentVersion, 2);
    // 150 + (14*4 = 56) + 200 + 250 = 656
    assert.equal(rResubmit.body.claim.totalClaimed, 656);

    // Original v1 snapshot remains completely untouched!
    const rev1AfterSnap = await db.doc(`companies/C2_MAIN/claims/${claimIdE1}/revisions/v1`).get();
    const rev2Snap = await db.doc(`companies/C2_MAIN/claims/${claimIdE1}/revisions/v2`).get();
    assert.equal(rev1AfterSnap.data().snapshot.totalClaimed, 648);
    assert.equal(rev2Snap.exists, true);
    assert.equal(rev2Snap.data().snapshot.totalClaimed, 656);
    assert.equal(rev2Snap.data().actionType, 'Resubmitted');
  });

  await t.test('6. Duplicate expenses blocked, late exception authorized, and concurrent submissions race-safe', async () => {
    const claimIdPrevE1 = `C2_MAIN_E1_${ist.prevMonthKey}`;
    const recPrev = await uploadValidReceiptToEmulator('C2_MAIN', 'E1', claimIdPrevE1, 'EXP_P1', 'prev.pdf');
    const prevDate = `${ist.prevMonthKey}-10`;

    // Duplicate identical expenses in same visit -> 400
    const rDupExp = await callApi(submitHandler, {
      token: e1.token,
      body: {
        action: 'submit',
        claimMonthKey: ist.prevMonthKey,
        visits: [{
          id: 'V1', customerName: 'Ansell', siteLocation: 'Erode', travelScope: 'Local', startDate: prevDate, endDate: prevDate,
          expenses: [
            { id: 'EXP_P1', date: prevDate, category: 'parking', travelScope: 'Local', description: 'Same Gate Parking', claimedAmount: 50, paymentSource: 'personal', receipts: [recPrev] },
            { id: 'EXP_P2', date: prevDate, category: 'parking', travelScope: 'Local', description: 'Same Gate Parking', claimedAmount: 50, paymentSource: 'personal', receipts: [recPrev] },
          ],
        }],
      },
    });
    assert.equal(rDupExp.statusCode, 400);

    // E2 submitting for previous month past deadline without exception -> 400
    const rE2Late = await callApi(submitHandler, {
      token: e2.token,
      body: {
        action: 'submit',
        claimMonthKey: ist.prevMonthKey,
        visits: [{
          id: 'V1', customerName: 'TVS', siteLocation: 'Hosur', travelScope: 'Local', startDate: prevDate, endDate: prevDate,
          expenses: [{ id: 'EXP_B', date: prevDate, category: 'own_bike', travelScope: 'Local', kilometres: 10, paymentSource: 'personal', receipts: [] }],
        }],
      },
    });
    // Note: if test happens to run on days 1..3 of month, deadline isn't passed yet; check conditionally!
    const dayOfMonth = Number(ist.dateStr.split('-')[2]);
    if (dayOfMonth > 3) {
      assert.equal(rE2Late.statusCode, 400);
    }

    // E1 has Admin lateSubmissionExceptions for prevMonthKey -> allowed & flagged isLateSubmission (when >3rd)
    const rE1Late = await callApi(submitHandler, {
      token: e1.token,
      body: {
        action: 'submit',
        claimMonthKey: ist.prevMonthKey,
        visits: [{
          id: 'V1', customerName: 'Ansell', siteLocation: 'Erode', travelScope: 'Local', startDate: prevDate, endDate: prevDate,
          expenses: [{ id: 'EXP_P1', date: prevDate, category: 'parking', travelScope: 'Local', description: 'Plant Parking', claimedAmount: 50, paymentSource: 'personal', receipts: [recPrev] }],
        }],
      },
    });
    assert.equal(rE1Late.statusCode, 200);
    if (dayOfMonth > 3) {
      assert.equal(rE1Late.body.claim.isLateSubmission, true);
      assert.equal(rE1Late.body.claim.lateExceptionId, 'EXC_PREV');
    }

    // Concurrent duplicate submit race on E2 current month
    const claimIdE2 = `C2_MAIN_E2_${ist.monthKey}`;
    const e2Payload = {
      action: 'submit',
      claimMonthKey: ist.monthKey,
      visits: [{
        id: 'V_RACE',
        customerName: 'TVS',
        siteLocation: 'Hosur',
        travelScope: 'Local',
        startDate: ist.dateStr,
        endDate: ist.dateStr,
        expenses: [{
          id: 'EXP_RACE',
          date: ist.dateStr,
          category: 'own_bike',
          travelScope: 'Local',
          description: 'Hosur round trip',
          kilometres: 20,
          paymentSource: 'personal',
          receipts: [],
        }],
      }],
    };
    const [raceA, raceB] = await Promise.all([
      callApi(submitHandler, { token: e2.token, body: e2Payload }),
      callApi(submitHandler, { token: e2.token, body: e2Payload }),
    ]);
    const codes = [raceA.statusCode, raceB.statusCode].sort();
    assert.deepEqual(codes, [200, 409]);

    const e2DocsSnap = await db
      .collection('companies/C2_MAIN/claims')
      .where('employeeId', '==', 'E2')
      .where('claimMonthKey', '==', ist.monthKey)
      .get();
    assert.equal(e2DocsSnap.size, 1);
    assert.equal(e2DocsSnap.docs[0].id, claimIdE2);
  });

  await testEnv.cleanup();
});
