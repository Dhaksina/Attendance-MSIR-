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
const claimsDefaults = jiti('../src/utils/claimsDefaults.ts');
const shared = jiti('../api/claims/_shared.ts');
const settingsHandler = unwrapDefault(jiti('../api/claims/_settings.ts'));
const submitHandler = unwrapDefault(jiti('../api/claims/submit.ts'));
const reviewHandler = unwrapDefault(jiti('../api/claims/review.ts'));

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

async function callApi(handler, { method = 'POST', body = {}, token = null, ip = '127.0.0.1', headers = {} }) {
  const req = {
    method,
    body,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      'x-forwarded-for': ip,
      ...headers,
    },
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

test('Phase 1D.2c-1 Emulator Regression: Backend Claims Settings, Submission, Review, Precision & Idempotency', async (t) => {
  if (!getApps().length) {
    initAdminApp({ projectId: PROJECT_ID, storageBucket: BUCKET_NAME });
  }
  const db = getAdminDb();
  const auth = getAdminAuth();
  const bucket = getAdminStorage().bucket(BUCKET_NAME);
  const ist = getCurrentIstDateParts();
  const companyId = 'P1D2C1_MAIN';

  for (const col of ['claims', 'advances', 'audit_logs', 'claims_idempotency', 'employees', 'claims_settings']) {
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
    const email = `p1d2c1.${employeeId.toLowerCase()}@auth.atenhr.invalid`;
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
    companyName: 'Phase 1D2c1 Co',
    packageType: 'HRMS + Claims',
    claimsEnabled: true,
    status: 'Active',
  });

  const adminToken = await upsertUser({ employeeId: 'ADMIN', fullName: 'C1 Admin', role: 'admin' });
  const mgrToken = await upsertUser({ employeeId: 'MGR_C1', fullName: 'C1 Manager', role: 'manager' });
  const emp1Token = await upsertUser({ employeeId: 'EMP_C1', fullName: 'C1 Employee', role: 'employee', managerEmployeeId: 'MGR_C1' });
  const emp2Token = await upsertUser({ employeeId: 'EMP_C2', fullName: 'C2 Employee', role: 'employee', managerEmployeeId: 'MGR_C1' });

  async function seedReceipt(employeeId, claimId, fileName = 'bill.jpg') {
    const storagePath = `companies/${companyId}/claims/${employeeId}/${claimId}/${fileName}`;
    // Valid JPEG magic header bytes (FF D8 FF E0)
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    await bucket.file(storagePath).save(jpegBytes, {
      contentType: 'image/jpeg',
    });
    const storageHost = process.env.FIREBASE_STORAGE_EMULATOR_HOST || '127.0.0.1:9199';
    const baseHost = storageHost.startsWith('http') ? storageHost : `http://${storageHost}`;
    const url = `${baseHost}/v0/b/${BUCKET_NAME}/o/${encodeURIComponent(storagePath)}?alt=media`;
    return {
      id: `REC_${fileName}`,
      fileName,
      storagePath,
      downloadUrl: url,
      fileUrl: url,
      fileType: 'image/jpeg',
      fileSizeBytes: jpegBytes.length,
      uploadedAt: new Date().toISOString(),
    };
  }

  await t.test('1. Claims Settings dual-read/dual-write, validation & idempotent replay', async () => {
    const base = claimsDefaults.buildDefaultClaimsSettings(companyId);

    // Reject conflicting dual inputs & >2 decimal inputs
    const conflictRes = await callApi(settingsHandler, {
      token: adminToken,
      body: {
        settings: {
          ...base,
          ownBikeRatePerKm: 4.5,
          ownBikeRatePerKmPaise: 400,
        },
      },
    });
    assert.equal(conflictRes.statusCode, 400);
    assert.match(conflictRes.body.error, /Conflicting/i);

    const overPrecRes = await callApi(settingsHandler, {
      token: adminToken,
      body: {
        settings: {
          ...base,
          mealReceiptRequiredAbove: '350.123',
        },
      },
    });
    assert.equal(overPrecRes.statusCode, 400);
    assert.match(overPrecRes.body.error, /decimal/i);

    // Valid dual-write update with idempotencyKey (paise-only mealReceiptRequiredAbovePaise)
    const { mealReceiptRequiredAbove: _omitMealRupee, ...baseWithoutMealRupee } = base;
    const validPayload = {
      idempotencyKey: 'set-cfg-001',
      settings: {
        ...baseWithoutMealRupee,
        ownBikeRatePerKm: 4.25,
        ownBikeRatePerKmPaise: 425,
        mealReceiptRequiredAbovePaise: 40000, // paise-only input -> 400
        submissionDeadlineDay: 28,
        designationCaps: [
          {
            designation: 'Calibration Engineer',
            mealLocalDailyCap: 400,
            mealLocalDailyCapPaise: 40000,
            mealOutstationDailyCapPaise: 65000,
            lodgeLocalDailyCap: 1500,
            lodgeOutstationDailyCap: 2500,
          },
        ],
        employeeSiteAllowance: {
          EMP_C1: { enabled: true, dailyRatePaise: 7500 },
        },
      },
    };
    const ok1 = await callApi(settingsHandler, { token: adminToken, body: validPayload });
    assert.equal(ok1.statusCode, 200, ok1.body?.error);
    assert.equal(ok1.body.settings.ownBikeRatePerKm, 4.25);
    assert.equal(ok1.body.settings.ownBikeRatePerKmPaise, 425);
    assert.equal(ok1.body.settings.mealReceiptRequiredAbove, 400);
    assert.equal(ok1.body.settings.mealReceiptRequiredAbovePaise, 40000);
    assert.equal(ok1.body.settings.moneyPrecisionVersion, 1);
    assert.equal(ok1.body.settings.designationCaps[0].mealOutstationDailyCap, 650);
    assert.equal(ok1.body.settings.designationCaps[0].mealOutstationDailyCapPaise, 65000);
    assert.equal(ok1.body.settings.employeeSiteAllowance.EMP_C1.dailyRate, 75);
    assert.equal(ok1.body.settings.employeeSiteAllowance.EMP_C1.dailyRatePaise, 7500);

    // Replay same idempotencyKey returns cached replay cleanly
    const okReplay = await callApi(settingsHandler, { token: adminToken, body: validPayload });
    assert.equal(okReplay.statusCode, 200);
    assert.equal(okReplay.body.idempotentReplay, true);
    assert.equal(okReplay.body.settings.ownBikeRatePerKmPaise, 425);

    // Corrupt stored settings *Paise fails closed with 400 in mergeClaimsSettingsFromDoc
    assert.throws(
      () => shared.mergeClaimsSettingsFromDoc(companyId, { ownBikeRatePerKmPaise: 425.5 }),
      (err) => err.statusCode === 400
    );
  });

  await t.test('2. Submit/Resubmit dual-write, over-precision/conflict rejection, Draft 0 approved/payable & siteAllowance audit total', async () => {
    const claimId = `${companyId}_EMP_C1_${ist.monthKey}`;
    const rec = await seedReceipt('EMP_C1', claimId, 'transport.jpg');

    // Reject conflicting claimedPaise vs claimedAmount & >2 decimals
    const badConflict = await callApi(submitHandler, {
      token: emp1Token,
      body: {
        action: 'draft',
        claimMonthKey: ist.monthKey,
        visits: [
          {
            id: 'V1',
            customerName: 'TVS',
            siteLocation: 'Hosur',
            travelScope: 'Local',
            startDate: ist.dateStr,
            endDate: ist.dateStr,
            expenses: [
              {
                id: 'E1',
                date: ist.dateStr,
                category: 'public_transport',
                claimedAmount: 100,
                claimedPaise: 15000,
                description: 'Bus',
                paymentSource: 'personal',
                receipts: [rec],
              },
            ],
          },
        ],
      },
    });
    assert.equal(badConflict.statusCode, 400);
    assert.match(badConflict.body.error, /Conflicting/i);

    const badPrecision = await callApi(submitHandler, {
      token: emp1Token,
      body: {
        action: 'draft',
        claimMonthKey: ist.monthKey,
        visits: [
          {
            id: 'V1',
            customerName: 'TVS',
            siteLocation: 'Hosur',
            travelScope: 'Local',
            startDate: ist.dateStr,
            endDate: ist.dateStr,
            expenses: [
              {
                id: 'E1',
                date: ist.dateStr,
                category: 'public_transport',
                claimedAmount: '100.129',
                description: 'Bus',
                paymentSource: 'personal',
                receipts: [rec],
              },
            ],
          },
        ],
      },
    });
    assert.equal(badPrecision.statusCode, 400);
    assert.match(badPrecision.body.error, /decimal/i);

    // Pre-seed siteAllowance on claim doc to verify submit revision/audit uses synced totalClaimed (visits + allowance)
    await db.doc(`companies/${companyId}/claims/${claimId}`).set({
      id: claimId,
      companyId,
      employeeId: 'EMP_C1',
      claimMonthKey: ist.monthKey,
      status: 'Draft',
      currentVersion: 0,
      visits: [],
      siteAllowance: {
        dailyRate: 50,
        dailyRatePaise: 5000,
        daysCount: 1,
        generatedAmount: 50,
        generatedPaise: 5000,
        approvedAmount: 50,
        approvedPaise: 5000,
        status: 'Generated',
      },
      totalApproved: 999, // stale value that submit must reset to 0
      outstandingPayable: 999,
    });

    // Submit with paise-only expense + bike expense + idempotencyKey
    const submitBody = {
      action: 'submit',
      claimMonthKey: ist.monthKey,
      idempotencyKey: 'sub-c1-001',
      visits: [
        {
          id: 'V1',
          customerName: 'TVS',
          siteLocation: 'Hosur',
          travelScope: 'Local',
          startDate: ist.dateStr,
          endDate: ist.dateStr,
          expenses: [
            {
              id: 'E1',
              date: ist.dateStr,
              category: 'public_transport',
              claimedPaise: 15025, // paise-only ₹150.25
              description: 'Train',
              paymentSource: 'personal',
              receipts: [rec],
            },
            {
              id: 'E2',
              date: ist.dateStr,
              category: 'own_bike',
              kilometres: 10, // @ ₹4.25/km = ₹42.50 (4250 paise)
              description: 'Bike ride',
              paymentSource: 'personal',
              receipts: [],
            },
          ],
        },
      ],
    };

    // Concurrent duplicate submit with same idempotencyKey -> serialized safely without duplicate revisions
    const [sub1, sub2] = await Promise.all([
      callApi(submitHandler, { token: emp1Token, body: submitBody }),
      callApi(submitHandler, { token: emp1Token, body: submitBody }),
    ]);
    assert.equal(sub1.statusCode, 200, sub1.body?.error);
    assert.equal(sub2.statusCode, 200, sub2.body?.error);
    assert.equal([sub1.body.idempotentReplay, sub2.body.idempotentReplay].filter(Boolean).length, 1);

    const savedClaim = (await db.doc(`companies/${companyId}/claims/${claimId}`).get()).data();
    // 15025 + 4250 + 5000 (siteAllowance) = 24275 paise (₹242.75)
    assert.equal(savedClaim.totalClaimedPaise, 24275);
    assert.equal(savedClaim.totalClaimed, 242.75);
    assert.equal(savedClaim.totalApproved, 0);
    assert.equal(savedClaim.totalApprovedPaise, 0);
    assert.equal(savedClaim.outstandingPayable, 0);
    assert.equal(savedClaim.outstandingPayablePaise, 0);
    assert.equal(savedClaim.moneyPrecisionVersion, 1);
    assert.equal(savedClaim.visits[0].expenses[0].claimedAmount, 150.25);
    assert.equal(savedClaim.visits[0].expenses[0].claimedPaise, 15025);
    assert.equal(savedClaim.visits[0].expenses[1].ratePerKm, 4.25);
    assert.equal(savedClaim.visits[0].expenses[1].ratePerKmPaise, 425);
    assert.equal(savedClaim.visits[0].expenses[1].claimedPaise, 4250);

    // Revision v1 comment & snapshot include synced siteAllowance total ₹242.75
    const rev1 = (await db.doc(`companies/${companyId}/claims/${claimId}/revisions/v1`).get()).data();
    assert.match(rev1.comments, /242\.75/);
    assert.equal(rev1.snapshot.totalClaimedPaise, 24275);

    // Reusing same idempotencyKey for a different action fails 409
    const reuseFail = await callApi(submitHandler, {
      token: emp1Token,
      body: { ...submitBody, action: 'draft' },
    });
    assert.equal(reuseFail.statusCode, 409);
  });

  await t.test('3. Review dual-write, mismatched/corrupt claim handling, Phase 1C advance reconciliation & idempotency', async () => {
    const claimId = `${companyId}_EMP_C2_${ist.monthKey}`;
    const advId = `${companyId}_ADV_C2`;
    const rec = await seedReceipt('EMP_C2', claimId, 'hotel.jpg');

    await db.doc(`companies/${companyId}/advances/${advId}`).set({
      id: advId,
      companyId,
      employeeId: 'EMP_C2',
      employeeName: 'C2 Employee',
      siteLocation: 'Ennore',
      issuedAmount: 500,
      issuedPaise: 50000,
      expensesAdjustedAmount: 0,
      expensesAdjustedPaise: 0,
      cashReturnedAmount: 0,
      cashReturnedPaise: 0,
      excessReimbursedAmount: 0,
      excessReimbursedPaise: 0,
      shortfallDueAmount: 0,
      shortfallDuePaise: 0,
      outstandingBalance: 500,
      outstandingPaise: 50000,
      settlementStatus: 'Active',
      adjustments: [],
    });

    // Submit mixed claim: ₹300 advance + ₹200 personal
    const sub = await callApi(submitHandler, {
      token: emp2Token,
      body: {
        action: 'submit',
        claimMonthKey: ist.monthKey,
        visits: [
          {
            id: 'V1',
            customerName: 'Ashok Leyland',
            siteLocation: 'Ennore',
            travelScope: 'Local',
            startDate: ist.dateStr,
            endDate: ist.dateStr,
            expenses: [
              {
                id: 'E_ADV',
                date: ist.dateStr,
                category: 'cab_taxi',
                claimedAmount: 300,
                description: 'Cab',
                paymentSource: 'advance',
                advanceId: advId,
                receipts: [rec],
              },
              {
                id: 'E_PER',
                date: ist.dateStr,
                category: 'meals',
                claimedAmount: 200,
                description: 'Lunch',
                paymentSource: 'personal',
                receipts: [],
              },
            ],
          },
        ],
      },
    });
    assert.equal(sub.statusCode, 200, sub.body?.error);

    // Manager approves
    const mgrApp = await callApi(reviewHandler, {
      token: mgrToken,
      body: { claimId, action: 'manager_approve', idempotencyKey: 'rev-mgr-1' },
    });
    assert.equal(mgrApp.statusCode, 200);
    // Replay returns idempotentReplay
    const mgrReplay = await callApi(reviewHandler, {
      token: mgrToken,
      body: { claimId, action: 'manager_approve', idempotencyKey: 'rev-mgr-1' },
    });
    assert.equal(mgrReplay.statusCode, 200);
    assert.equal(mgrReplay.body.idempotentReplay, true);

    // Reject conflicting approvedPaise vs approvedAmount
    const badEdit = await callApi(reviewHandler, {
      token: adminToken,
      body: {
        claimId,
        action: 'admin_partial_approve',
        reductionReason: 'Test conflict',
        expenseEdits: [{ expenseId: 'E_PER', approvedAmount: 150, approvedPaise: 10000 }],
      },
    });
    assert.equal(badEdit.statusCode, 400);

    // Simulate a dual-money mismatch on stored E_PER claimedPaise (20000 authoritative) vs stale claimedAmount (150)
    // Review must use authoritative 20000 paise, log mismatch diagnostic, and never silently overwrite claimedAmount on E_PER if unedited
    const claimSnap = await db.doc(`companies/${companyId}/claims/${claimId}`).get();
    const mutatedClaim = claimSnap.data();
    mutatedClaim.visits[0].expenses[1].claimedAmount = 150; // stale rupee
    mutatedClaim.visits[0].expenses[1].claimedPaise = 20000; // authoritative paise
    await db.doc(`companies/${companyId}/claims/${claimId}`).set(mutatedClaim);

    // Admin partial approve: reduce E_PER to ₹150.50 (15050 paise) using paise-only edit
    const admPartial = await callApi(reviewHandler, {
      token: adminToken,
      body: {
        claimId,
        action: 'admin_partial_approve',
        idempotencyKey: 'rev-adm-partial-1',
        reductionReason: 'Capped meal',
        expenseEdits: [{ expenseId: 'E_PER', approvedPaise: 15050 }],
      },
    });
    assert.equal(admPartial.statusCode, 200);
    assert.equal(admPartial.body.claim.totalApprovedPaise, 15050);
    assert.equal(admPartial.body.claim.totalApproved, 150.5);
    assert.equal(admPartial.body.claim.advanceApprovedPaise, 30000);
    assert.equal(admPartial.body.claim.grossApprovedPaise, 45050);
    assert.equal(admPartial.body.claim.outstandingPayablePaise, 15050);
    assert.equal(admPartial.body.claim.visits[0].expenses[1].claimedAmount, 150); // source legacy claimedAmount NOT overwritten
    assert.equal(admPartial.body.claim.visits[0].expenses[1].claimedPaise, 20000);
    assert.equal(admPartial.body.claim.visits[0].expenses[1].approvedPaise, 15050);

    // Advance reconciled cleanly with dual fields
    const advAfter = (await db.doc(`companies/${companyId}/advances/${advId}`).get()).data();
    assert.equal(advAfter.expensesAdjustedPaise, 30000);
    assert.equal(advAfter.expensesAdjustedAmount, 300);
    assert.equal(advAfter.outstandingPaise, 20000);
    assert.equal(advAfter.outstandingBalance, 200);
    assert.equal(advAfter.adjustments[0].amountPaise, 30000);
    assert.equal(advAfter.moneyPrecisionVersion, 1);

    // Audit log recorded the mismatch diagnostic
    const admAudits = await db
      .collection(`companies/${companyId}/audit_logs`)
      .where('action', '==', 'CLAIM_ADMIN_PARTIAL_APPROVE')
      .get();
    assert.equal(admAudits.size, 1);
    const details = admAudits.docs[0].data().details;
    assert.equal(Array.isArray(details.moneyMismatchDiagnostics), true);
    assert.equal(details.moneyMismatchDiagnostics[0].paiseValue, 20000);
    assert.equal(details.moneyMismatchDiagnostics[0].legacyAsPaise, 15000);

    // Admin return reverses advance adjustment cleanly
    const admReturn = await callApi(reviewHandler, {
      token: adminToken,
      body: { claimId, action: 'admin_return', comments: 'Need updated taxi bill' },
    });
    assert.equal(admReturn.statusCode, 200);
    assert.equal(admReturn.body.claim.totalApprovedPaise, 0);
    assert.equal(admReturn.body.claim.outstandingPayablePaise, 0);
    const advRestored = (await db.doc(`companies/${companyId}/advances/${advId}`).get()).data();
    assert.equal(advRestored.expensesAdjustedPaise, 0);
    assert.equal(advRestored.outstandingPaise, 50000);

    // Corrupt *Paise on claim fails closed with 400
    await db.doc(`companies/${companyId}/claims/${claimId}`).update({ totalPaidPaise: 12.5 });
    const corruptFail = await callApi(reviewHandler, {
      token: adminToken,
      body: { claimId, action: 'admin_reject', comments: 'Corrupt check' },
    });
    assert.equal(corruptFail.statusCode, 400);
    assert.match(corruptFail.body.error, /Invalid integer paise/i);
  });
});
