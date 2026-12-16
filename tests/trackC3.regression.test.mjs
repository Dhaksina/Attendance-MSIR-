import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { initializeApp as initAdminApp, getApps } from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import { getFirestore as getAdminDb } from 'firebase-admin/firestore';
import { getStorage as getAdminStorage } from 'firebase-admin/storage';
import { assertFails, initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, setDoc, updateDoc } from 'firebase/firestore';
import jitiFactory from 'jiti';

const PROJECT_ID = 'attendancemsir';
const BUCKET_NAME = `${PROJECT_ID}.firebasestorage.app`;
const jiti = jitiFactory(import.meta.url, { interopDefault: true });

const unwrapDefault = (m) => (m && typeof m === 'object' && 'default' in m ? m.default : m);
const submitHandler = unwrapDefault(jiti('../api/claims/submit.ts'));
const reviewHandler = unwrapDefault(jiti('../api/claims/review.ts'));
const siteAllowanceHandler = unwrapDefault(jiti('../api/claims/_siteAllowance.ts'));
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
  const prevMonthKey =
    mm === '01' ? `${yyyy - 1}-12` : `${yyyy}-${String(Number(mm) - 1).padStart(2, '0')}`;
  return {
    dateStr: `${yyyy}-${mm}-${dd}`,
    monthKey: `${yyyy}-${mm}`,
    prevMonthKey,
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

test('Track C3 Regression (Emulator): Manager & Admin Approvals, Partial Reasons, Immutable History & ₹50 Onsite Allowance', async (t) => {
  if (getApps().length === 0) {
    initAdminApp({ projectId: PROJECT_ID, storageBucket: BUCKET_NAME });
  }
  const db = getAdminDb();
  const auth = getAdminAuth();
  const bucket = getAdminStorage().bucket(BUCKET_NAME);
  const ist = getCurrentIstDateParts();
  // Use prevMonthKey dates so 8 distinct historical days always exist regardless of day-of-month!
  const targetMonth = ist.prevMonthKey;
  const d1 = `${targetMonth}-02`;
  const d2 = `${targetMonth}-03`;
  const d3 = `${targetMonth}-04`;
  const dOffice = `${targetMonth}-05`;
  const dWfh = `${targetMonth}-06`;
  const dUnapproved = `${targetMonth}-07`;
  const dHoliday = `${targetMonth}-08`;
  const dLeave = `${targetMonth}-09`;
  const dHalf = `${targetMonth}-10`;

  const fsHostPort = (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080').split(':');
  const testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: fs.readFileSync('firestore.rules', 'utf8'),
      host: fsHostPort[0],
      port: Number(fsHostPort[1] || 8080),
    },
  });

  // Clean up any leftover data in C3 test companies
  for (const cid of ['C3_MAIN', 'C3_OTHER']) {
    const claimsSnap = await db.collection(`companies/${cid}/claims`).get();
    for (const d of claimsSnap.docs) {
      const revs = await d.ref.collection('revisions').get();
      for (const r of revs.docs) await r.ref.delete();
      const logs = await d.ref.collection('audit_logs').get();
      for (const l of logs.docs) await l.ref.delete();
      await d.ref.delete();
    }
    const runsSnap = await db.collection(`companies/${cid}/site_allowance_runs`).get();
    for (const r of runsSnap.docs) await r.ref.delete();
    const attSnap = await db.collection(`companies/${cid}/attendance`).get();
    for (const a of attSnap.docs) await a.ref.delete();
    const lvSnap = await db.collection(`companies/${cid}/leave_requests`).get();
    for (const l of lvSnap.docs) await l.ref.delete();
  }

  async function upsertUser(companyId, { employeeId, fullName, role, managerEmployeeId = null, fieldWorkAuthorized = true }) {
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
      fieldWorkAuthorized,
      status: 'Active',
      updatedAt: new Date().toISOString(),
    });
    const ct = await auth.createCustomToken(userRec.uid, { companyId, employeeId, role, authVersion: 1 });
    return {
      uid: userRec.uid,
      token: await exchangeCustomTokenForIdToken(ct),
    };
  }

  await db.doc('companies/C3_MAIN').set({
    companyId: 'C3_MAIN',
    companyCode: 'C3_MAIN',
    companyName: 'C3 Test Corp',
    packageType: 'HRMS + Claims',
    claimsEnabled: true,
    status: 'Active',
  });
  await db.doc('companies/C3_OTHER').set({
    companyId: 'C3_OTHER',
    companyCode: 'C3_OTHER',
    companyName: 'C3 Other Corp',
    packageType: 'HRMS + Claims',
    claimsEnabled: true,
    status: 'Active',
  });

  await db.doc('companies/C3_MAIN/claims_settings/config').set({
    ...claimsDefaults.buildDefaultClaimsSettings('C3_MAIN'),
    employeeSiteAllowance: {
      E1: { employeeId: 'E1', enabled: true, dailyRate: 50 },
      E2: { employeeId: 'E2', enabled: false, dailyRate: 50 },
    },
    lateSubmissionExceptions: [
      {
        id: 'EXC_C3_E1',
        employeeId: 'E1',
        employeeName: 'Engineer One',
        claimMonth: targetMonth,
        extendedUntilDate: ist.dateStr,
        reason: 'C3 Audit Run',
        authorizedBy: 'ADMIN',
        authorizedAt: new Date().toISOString(),
      },
      {
        id: 'EXC_C3_E2',
        employeeId: 'E2',
        employeeName: 'Engineer Two',
        claimMonth: targetMonth,
        extendedUntilDate: ist.dateStr,
        reason: 'C3 Audit Run',
        authorizedBy: 'ADMIN',
        authorizedAt: new Date().toISOString(),
      },
      {
        id: 'EXC_C3_M1',
        employeeId: 'M1',
        employeeName: 'Manager One',
        claimMonth: targetMonth,
        extendedUntilDate: ist.dateStr,
        reason: 'C3 Audit Run',
        authorizedBy: 'ADMIN',
        authorizedAt: new Date().toISOString(),
      },
    ],
  });

  await db.doc('companies/C3_MAIN/settings/attendance').set({
    holidays: [{ date: dHoliday, name: 'Public Calibration Holiday' }],
  });

  const adminUser = await upsertUser('C3_MAIN', { employeeId: 'ADMIN', fullName: 'Company Admin', role: 'admin' });
  const mgr1 = await upsertUser('C3_MAIN', { employeeId: 'M1', fullName: 'Manager One', role: 'manager', managerEmployeeId: null });
  const mgrOther = await upsertUser('C3_MAIN', { employeeId: 'M2', fullName: 'Manager Two', role: 'manager', managerEmployeeId: null });
  const emp1 = await upsertUser('C3_MAIN', { employeeId: 'E1', fullName: 'Engineer One', role: 'employee', managerEmployeeId: 'M1' });
  const emp2 = await upsertUser('C3_MAIN', { employeeId: 'E2', fullName: 'Engineer Two', role: 'employee', managerEmployeeId: 'M1' });
  const otherAdmin = await upsertUser('C3_OTHER', { employeeId: 'ADMIN', fullName: 'Other Admin', role: 'admin' });

  const claimIdE1 = `C3_MAIN_E1_${targetMonth}`;
  const claimIdE2 = `C3_MAIN_E2_${targetMonth}`;
  const claimIdM1 = `C3_MAIN_M1_${targetMonth}`;

  async function uploadRec(empId, claimId, expId) {
    const rec = makeFakeReceipt('C3_MAIN', empId, claimId, expId);
    await bucket.file(rec.storagePath).save(Buffer.from('%PDF-1.4 receipt'), {
      metadata: { contentType: 'application/pdf' },
    });
    return rec;
  }

  const recE1Bus = await uploadRec('E1', claimIdE1, 'EXP_BUS');
  const recE1Cab = await uploadRec('E1', claimIdE1, 'EXP_CAB');
  const recE2Bus = await uploadRec('E2', claimIdE2, 'EXP_BUS2');
  const recM1Bus = await uploadRec('M1', claimIdM1, 'EXP_M1');

  const submitResE1 = await callApi(submitHandler, {
    token: emp1.token,
    body: {
      action: 'submit',
      claimMonthKey: targetMonth,
      visits: [
        {
          id: 'V1',
          customerName: 'Ansell',
          siteLocation: 'Erode',
          travelScope: 'Local',
          startDate: d1,
          endDate: d2,
          expenses: [
            {
              id: 'EXP_BUS',
              date: d1,
              category: 'public_transport',
              travelScope: 'Local',
              description: 'Bus ticket',
              claimedAmount: 200,
              paymentSource: 'personal',
              receipts: [recE1Bus],
            },
            {
              id: 'EXP_CAB',
              date: d2,
              category: 'cab_taxi',
              travelScope: 'Local',
              description: 'Local auto/cab',
              claimedAmount: 400,
              paymentSource: 'personal',
              receipts: [recE1Cab],
            },
          ],
        },
      ],
    },
  });
  assert.equal(submitResE1.statusCode, 200);
  assert.equal(submitResE1.body.claim.status, 'Submitted');

  // Also submit M1 claim (self-approval test) & E2 claim (full approval + reject test)
  const submitResM1 = await callApi(submitHandler, {
    token: mgr1.token,
    body: {
      action: 'submit',
      claimMonthKey: targetMonth,
      visits: [{
        id: 'VM1', customerName: 'TVS', siteLocation: 'Hosur', travelScope: 'Local', startDate: d1, endDate: d1,
        expenses: [{ id: 'EXP_M1', date: d1, category: 'public_transport', travelScope: 'Local', description: 'Bus', claimedAmount: 100, paymentSource: 'personal', receipts: [recM1Bus] }],
      }],
    },
  });
  assert.equal(submitResM1.statusCode, 200);

  const submitResE2 = await callApi(submitHandler, {
    token: emp2.token,
    body: {
      action: 'submit',
      claimMonthKey: targetMonth,
      visits: [{
        id: 'VE2', customerName: 'Hyundai', siteLocation: 'Sriperumbudur', travelScope: 'Local', startDate: d1, endDate: d1,
        expenses: [{ id: 'EXP_BUS2', date: d1, category: 'public_transport', travelScope: 'Local', description: 'Bus', claimedAmount: 250, paymentSource: 'personal', receipts: [recE2Bus] }],
      }],
    },
  });
  assert.equal(submitResE2.statusCode, 200);

  await t.test('1. Manager authorization: self-approval blocked, unassigned employee blocked, edits blocked, cross-company blocked', async () => {
    // Manager cannot approve own claim
    const selfRev = await callApi(reviewHandler, {
      token: mgr1.token,
      body: { claimId: claimIdM1, action: 'manager_approve' },
    });
    assert.equal(selfRev.statusCode, 403);

    // Unassigned manager M2 cannot approve E1's claim
    const unassRev = await callApi(reviewHandler, {
      token: mgrOther.token,
      body: { claimId: claimIdE1, action: 'manager_approve' },
    });
    assert.equal(unassRev.statusCode, 403);

    // Manager cannot edit claim amounts
    const editAttempt = await callApi(reviewHandler, {
      token: mgr1.token,
      body: {
        claimId: claimIdE1,
        action: 'manager_approve',
        expenseEdits: [{ expenseId: 'EXP_BUS', approvedAmount: 100 }],
      },
    });
    assert.equal(editAttempt.statusCode, 400);

    // Manager cannot run admin actions
    const adminAttempt = await callApi(reviewHandler, {
      token: mgr1.token,
      body: { claimId: claimIdE1, action: 'admin_approve' },
    });
    assert.equal(adminAttempt.statusCode, 403);

    // Cross-company admin denied
    const crossAdmin = await callApi(reviewHandler, {
      token: otherAdmin.token,
      body: { claimId: claimIdE1, action: 'admin_reject', comments: 'Cross co attempt' },
    });
    assert.equal(crossAdmin.statusCode, 404); // Not found inside C3_OTHER company namespace!

    // Mandatory comments on manager reject & return
    const noCommReject = await callApi(reviewHandler, {
      token: mgr1.token,
      body: { claimId: claimIdE1, action: 'manager_reject', comments: '' },
    });
    assert.equal(noCommReject.statusCode, 400);

    const noCommReturn = await callApi(reviewHandler, {
      token: mgr1.token,
      body: { claimId: claimIdE1, action: 'manager_return', comments: 'a' },
    });
    assert.equal(noCommReturn.statusCode, 400);

    // Admin cannot approve claim before Manager approval
    const earlyAdmin = await callApi(reviewHandler, {
      token: adminUser.token,
      body: { claimId: claimIdE1, action: 'admin_approve' },
    });
    assert.equal(earlyAdmin.statusCode, 409);
  });

  await t.test('2. Manager Return -> Employee Resubmit -> Manager Approve -> Admin Edit & Partial Approve with Mandatory Reason + Full Approve', async () => {
    // Manager returns E1 claim with comment -> v2 Returned
    const retRes = await callApi(reviewHandler, {
      token: mgr1.token,
      body: { claimId: claimIdE1, action: 'manager_return', comments: 'Correct cab fare to ₹350' },
    });
    assert.equal(retRes.statusCode, 200);
    assert.equal(retRes.body.claim.status, 'Returned');
    assert.equal(retRes.body.claim.currentVersion, 2);

    // Employee resubmits with updated amount -> v3 Submitted (retains v1 & v2)
    const resubRes = await callApi(submitHandler, {
      token: emp1.token,
      body: {
        action: 'resubmit',
        claimMonthKey: targetMonth,
        visits: [{
          id: 'V1', customerName: 'Ansell', siteLocation: 'Erode', travelScope: 'Local', startDate: d1, endDate: d2,
          expenses: [
            { id: 'EXP_BUS', date: d1, category: 'public_transport', travelScope: 'Local', description: 'Bus ticket', claimedAmount: 200, paymentSource: 'personal', receipts: [recE1Bus] },
            { id: 'EXP_CAB', date: d2, category: 'cab_taxi', travelScope: 'Local', description: 'Local cab updated', claimedAmount: 350, paymentSource: 'personal', receipts: [recE1Cab] },
          ],
        }],
      },
    });
    assert.equal(resubRes.statusCode, 200);
    assert.equal(resubRes.body.claim.status, 'Submitted');
    assert.equal(resubRes.body.claim.currentVersion, 3);
    assert.equal(resubRes.body.claim.totalClaimed, 550);

    // Manager approves E1 claim -> Manager Approved (v4)
    const mgrAppRes = await callApi(reviewHandler, {
      token: mgr1.token,
      body: { claimId: claimIdE1, action: 'manager_approve', comments: 'Verified bills' },
    });
    assert.equal(mgrAppRes.statusCode, 200);
    assert.equal(mgrAppRes.body.claim.status, 'Manager Approved');
    assert.equal(mgrAppRes.body.claim.currentVersion, 4);

    // Duplicate manager approval blocked (409)
    const dupMgrApp = await callApi(reviewHandler, {
      token: mgr1.token,
      body: { claimId: claimIdE1, action: 'manager_approve' },
    });
    assert.equal(dupMgrApp.statusCode, 409);

    // Admin Partial Approve WITHOUT reduction reason -> 400
    const badPartial = await callApi(reviewHandler, {
      token: adminUser.token,
      body: {
        claimId: claimIdE1,
        action: 'admin_partial_approve',
        expenseEdits: [{ expenseId: 'EXP_CAB', approvedAmount: 300 }],
      },
    });
    assert.equal(badPartial.statusCode, 400);

    // Admin Edit individual expense before final approval -> Pending Admin Review (v5)
    const editRes = await callApi(reviewHandler, {
      token: adminUser.token,
      body: {
        claimId: claimIdE1,
        action: 'admin_edit',
        reductionReason: 'Adjusted cab waiting charge before final sign-off',
        expenseEdits: [{ expenseId: 'EXP_CAB', approvedAmount: 320, reductionReason: 'Cab waiting fee excluded' }],
      },
    });
    assert.equal(editRes.statusCode, 200);
    assert.equal(editRes.body.claim.status, 'Pending Admin Review');
    assert.equal(editRes.body.claim.totalApproved, 520);
    assert.equal(editRes.body.claim.currentVersion, 5);

    // Admin Partial Approve -> Awaiting Payment (v6), records original/approved/reason
    const partialRes = await callApi(reviewHandler, {
      token: adminUser.token,
      body: {
        claimId: claimIdE1,
        action: 'admin_partial_approve',
        comments: 'Approved ₹500 after final audit',
        reductionReason: 'Capped local cab fare at ₹300',
        expenseEdits: [{ expenseId: 'EXP_CAB', approvedAmount: 300, reductionReason: 'Company local cab guideline' }],
      },
    });
    assert.equal(partialRes.statusCode, 200);
    assert.equal(partialRes.body.claim.status, 'Awaiting Payment');
    assert.equal(partialRes.body.claim.totalClaimed, 550);
    assert.equal(partialRes.body.claim.totalApproved, 500);
    assert.equal(partialRes.body.claim.outstandingPayable, 500);
    assert.equal(partialRes.body.claim.adminDecision.decision, 'Partially Approved');
    assert.equal(partialRes.body.claim.adminDecision.reductionReason, 'Capped local cab fare at ₹300');

    // E2 full approval flow -> Manager Approved -> Admin Approve -> Awaiting Payment
    const mgrAppE2 = await callApi(reviewHandler, {
      token: mgr1.token,
      body: { claimId: claimIdE2, action: 'manager_approve' },
    });
    assert.equal(mgrAppE2.statusCode, 200);

    const adminFullE2 = await callApi(reviewHandler, {
      token: adminUser.token,
      body: { claimId: claimIdE2, action: 'admin_approve', comments: 'All receipts verified' },
    });
    assert.equal(adminFullE2.statusCode, 200);
    assert.equal(adminFullE2.body.claim.status, 'Awaiting Payment');
    assert.equal(adminFullE2.body.claim.totalApproved, 250);
    assert.equal(adminFullE2.body.claim.adminDecision.decision, 'Approved');

    // Verify all 6 revisions retained and client cannot tamper with revisions or audit logs
    const revsSnap = await db.collection(`companies/C3_MAIN/claims/${claimIdE1}/revisions`).get();
    assert.equal(revsSnap.size, 6);
    const logsSnap = await db.collection(`companies/C3_MAIN/claims/${claimIdE1}/audit_logs`).get();
    assert.ok(logsSnap.size >= 6);

    const emp1Ctx = testEnv.authenticatedContext(emp1.uid, { companyId: 'C3_MAIN', employeeId: 'E1', role: 'employee' });
    await assertFails(
      updateDoc(doc(emp1Ctx.firestore(), `companies/C3_MAIN/claims/${claimIdE1}/revisions/v1`), { comments: 'hack' })
    );
    await assertFails(
      setDoc(doc(emp1Ctx.firestore(), `companies/C3_MAIN/claims/${claimIdE1}/audit_logs/FAKE`), { action: 'hack' })
    );
  });

  await t.test('3. Automatic Site Allowance (₹50/day): onsite only, deduplicated per date, excludes Office/WFH/Holiday/Leave/HalfDay, no duplicate run, Admin adjust & reject', async () => {
    // Seed comprehensive attendance records for E1 in targetMonth
    const seedAtt = async (id, date, status, locationType, policyCompliant = true) => {
      await db.doc(`companies/C3_MAIN/attendance/${id}`).set({
        id,
        companyId: 'C3_MAIN',
        employeeId: 'E1',
        employeeName: 'Engineer One',
        date,
        status,
        locationData: locationType ? { locationType, policyCompliant } : undefined,
      });
    };

    // Qualifying onsite Day 1 (two site visit attendance rows on SAME day d1 -> MUST count as ONCE = ₹50!)
    await seedAtt(`E1_${d1}_A`, d1, 'Present', 'Client On-Site', true);
    await seedAtt(`E1_${d1}_B`, d1, 'Present', 'Client On-Site', true);
    // Qualifying onsite Day 2 (Field Work, approved) -> ₹50
    await seedAtt(`E1_${d2}`, d2, 'Present', 'Field Work', true);
    // Qualifying onsite Day 3 (Client On-Site, approved) -> ₹50
    await seedAtt(`E1_${d3}`, d3, 'Present', 'Client On-Site', true);

    // Excluded days:
    // Office attendance (Present!) -> MUST be excluded!
    await seedAtt(`E1_${dOffice}`, dOffice, 'Present', 'Office', true);
    // WFH attendance (Present!) -> MUST be excluded!
    await seedAtt(`E1_${dWfh}`, dWfh, 'Present', 'Work From Home', true);
    // Unapproved Client On-Site (`policyCompliant: false`) -> MUST be excluded!
    await seedAtt(`E1_${dUnapproved}`, dUnapproved, 'Present', 'Client On-Site', false);
    // Holiday date marked Client On-Site -> MUST be excluded due to holiday calendar!
    await seedAtt(`E1_${dHoliday}`, dHoliday, 'Present', 'Client On-Site', true);
    // Approved Leave day with accidental Present -> MUST be excluded!
    await db.doc('companies/C3_MAIN/leave_requests/LV_E1_C3').set({
      id: 'LV_E1_C3',
      companyId: 'C3_MAIN',
      employeeId: 'E1',
      leaveType: 'Casual Leave',
      fromDate: dLeave,
      toDate: dLeave,
      days: 1,
      status: 'Approved',
    });
    await seedAtt(`E1_${dLeave}`, dLeave, 'Present', 'Client On-Site', true);
    // Half Day Leave -> MUST be excluded!
    await seedAtt(`E1_${dHalf}`, dHalf, 'Half Day Leave', 'Client On-Site', true);

    // Non-admin blocked from generating Site Allowance
    const mgrGen = await callApi(siteAllowanceHandler, {
      token: mgr1.token,
      body: { action: 'generate', employeeId: 'E1', claimMonthKey: targetMonth },
    });
    assert.equal(mgrGen.statusCode, 403);

    // Employee without site allowance enabled (E2) rejected (400)
    const e2Gen = await callApi(siteAllowanceHandler, {
      token: adminUser.token,
      body: { action: 'generate', employeeId: 'E2', claimMonthKey: targetMonth },
    });
    assert.equal(e2Gen.statusCode, 400);

    // Generate for E1 -> strictly 3 qualifying onsite dates (d1, d2, d3) * ₹50 = ₹150
    const genRes = await callApi(siteAllowanceHandler, {
      token: adminUser.token,
      body: { action: 'generate', employeeId: 'E1', claimMonthKey: targetMonth },
    });
    assert.equal(genRes.statusCode, 200);
    const sa = genRes.body.claim.siteAllowance;
    assert.equal(sa.eligiblePresentDays, 3);
    assert.deepEqual(sa.eligibleDates, [d1, d2, d3]);
    assert.equal(sa.dailyRate, 50);
    assert.equal(sa.generatedAmount, 150);
    assert.equal(sa.approvedAmount, 150);
    assert.equal(sa.excludedHalfDaysCount, 1);
    // Added onto E1 claim (expenses claimed 550 + 150 = 700; approved 500 + 150 = 650)
    assert.equal(genRes.body.claim.totalClaimed, 700);
    assert.equal(genRes.body.claim.totalApproved, 650);
    assert.equal(genRes.body.claim.outstandingPayable, 650);

    // Duplicate monthly generation MUST fail (409)
    const dupGen = await callApi(siteAllowanceHandler, {
      token: adminUser.token,
      body: { action: 'generate', employeeId: 'E1', claimMonthKey: targetMonth },
    });
    assert.equal(dupGen.statusCode, 409);

    // Firestore client cannot write site_allowance_runs directly
    const adminCtx = testEnv.authenticatedContext(adminUser.uid, { companyId: 'C3_MAIN', employeeId: 'ADMIN', role: 'admin' });
    await assertFails(
      setDoc(doc(adminCtx.firestore(), `companies/C3_MAIN/site_allowance_runs/FAKE_${targetMonth}`), { generatedAmount: 999 })
    );

    // Admin adjusts Site Allowance before payment (₹150 -> ₹100)
    const adjRes = await callApi(siteAllowanceHandler, {
      token: adminUser.token,
      body: { action: 'adjust', claimId: claimIdE1, approvedAmount: 100, reason: 'One site visit lasted < 2 hours' },
    });
    assert.equal(adjRes.statusCode, 200);
    assert.equal(adjRes.body.claim.siteAllowance.status, 'Edited');
    assert.equal(adjRes.body.claim.siteAllowance.approvedAmount, 100);
    assert.equal(adjRes.body.claim.totalApproved, 600);
    assert.equal(adjRes.body.claim.outstandingPayable, 600);

    // Admin rejects Site Allowance before payment -> ₹0
    const rejSaRes = await callApi(siteAllowanceHandler, {
      token: adminUser.token,
      body: { action: 'reject', claimId: claimIdE1, reason: 'Customer provided all site meals/allowances directly' },
    });
    assert.equal(rejSaRes.statusCode, 200);
    assert.equal(rejSaRes.body.claim.siteAllowance.status, 'Rejected');
    assert.equal(rejSaRes.body.claim.siteAllowance.approvedAmount, 0);
    assert.equal(rejSaRes.body.claim.totalApproved, 500);
    assert.equal(rejSaRes.body.claim.outstandingPayable, 500);

    // Verify source dates & adjustments logged in audit history
    const logsSnap = await db.collection(`companies/C3_MAIN/claims/${claimIdE1}/audit_logs`).get();
    const actions = logsSnap.docs.map((d) => d.data().action);
    assert.ok(actions.includes('Site Allowance Generated'));
    assert.ok(actions.includes('Site Allowance Edited'));
    assert.ok(actions.includes('Site Allowance Rejected'));

    // Once payment starts (totalPaid > 0), Admin cannot edit claim amounts or adjust Site Allowance (409)
    await db.doc(`companies/C3_MAIN/claims/${claimIdE1}`).update({
      totalPaid: 100,
      totalPaidPaise: 10000,
      outstandingPayable: 400,
      outstandingPayablePaise: 40000,
    });
    const postPayEdit = await callApi(reviewHandler, {
      token: adminUser.token,
      body: { claimId: claimIdE1, action: 'admin_edit', expenseEdits: [{ expenseId: 'EXP_BUS', approvedAmount: 100 }], reductionReason: 'Too late' },
    });
    assert.equal(postPayEdit.statusCode, 409);

    const postPaySa = await callApi(siteAllowanceHandler, {
      token: adminUser.token,
      body: { action: 'adjust', claimId: claimIdE1, approvedAmount: 50, reason: 'Too late' },
    });
    assert.equal(postPaySa.statusCode, 409);
  });

  await testEnv.cleanup();
});
