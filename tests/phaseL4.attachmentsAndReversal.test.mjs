import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { getBytes, ref, uploadBytes } from 'firebase/storage';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const { getAdminDb, getAdminStorageBucket } = jiti('../api/_lib/firebaseAdmin.ts');
const {
  commitStorageReservation,
  deleteTenantStorageObject,
  reserveStorageQuota,
} = jiti('../api/_lib/storageQuota.ts');
const approvalsHandler = jiti('../api/approvals/action.ts').default;
const { validateLeaveAttachmentFile } = jiti('../src/services/leaveStorageService.ts');
const { normalizeLeaveCategoryPolicyConfig } = jiti('../src/utils/leavePolicyEngine.ts');
const { isLeaveActiveOnDate } = jiti('../src/utils/attendanceStatusEngine.ts');

const hasIsolatedEmulator =
  process.env.FIRESTORE_EMULATOR_HOST === '127.0.0.1:38080' &&
  process.env.FIREBASE_AUTH_EMULATOR_HOST === '127.0.0.1:39099' &&
  Boolean(process.env.FIREBASE_STORAGE_EMULATOR_HOST);

const AUTH_EMU = 'http://127.0.0.1:39099';
const API_KEY = 'fake-api-key';

async function createAuthUser(email, customClaims, password = 'Password123!') {
  const res = await fetch(`${AUTH_EMU}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=${API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  const signUp = await res.json();
  await fetch(`${AUTH_EMU}/identitytoolkit.googleapis.com/v1/accounts:update?key=${API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner' },
    body: JSON.stringify({
      localId: signUp.localId,
      customAttributes: JSON.stringify(customClaims),
    }),
  });
  const signInRes = await fetch(
    `${AUTH_EMU}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    }
  );
  const signIn = await signInRes.json();
  return { localId: signUp.localId, idToken: signIn.idToken };
}

test('Phase L4 Stage 1 Unit: validateLeaveAttachmentFile enforces MIME, extension, and 5 MB size', () => {
  assert.equal(validateLeaveAttachmentFile({ name: 'doc.pdf', type: 'application/pdf', size: 1024 }).valid, true);
  assert.equal(validateLeaveAttachmentFile({ name: 'img.webp', type: 'image/webp', size: 5000 }).valid, true);
  assert.equal(validateLeaveAttachmentFile({ name: 'bad.exe', type: 'application/octet-stream', size: 100 }).valid, false);
  assert.equal(validateLeaveAttachmentFile({ name: 'spoof.exe', type: 'application/pdf', size: 100 }).valid, false);
  assert.equal(validateLeaveAttachmentFile({ name: 'empty.pdf', type: 'application/pdf', size: 0 }).valid, false);
  assert.equal(validateLeaveAttachmentFile({ name: 'big.pdf', type: 'application/pdf', size: 6 * 1024 * 1024 }).valid, false);
});

test(
  'Phase L4 Stage 1 Emulator: Storage rules, quota accounting, path spoofing rejection, RBAC read/write, cancel cleanup & idempotency',
  { skip: !hasIsolatedEmulator && 'Requires isolated Firebase Auth, Firestore & Storage Emulators' },
  async () => {
    const db = getAdminDb();
    const cid = 'L4_ATT_A';
    const otherCid = 'L4_ATT_B';

    const policy = {
      companyId: cid,
      activeVersionId: 'v_l4_1',
      effectiveFrom: '2026-01-01',
      leaveYearType: 'apr_mar',
      leaveYearStartMonth: 4,
      leaveYearStartDay: 1,
      sandwichLeaveEnabled: false,
      probationPolicy: {
        enabled: false,
        durationMonths: 0,
        blockPaidLeaveDuringProbation: false,
        roundingUnit: 0.5,
        roundingMode: 'half_up',
      },
      resignationPolicy: {
        settlementEnabled: true,
        excludeUnearnedAdvanceFromSettlement: true,
        flagExcessUsedForPayrollReview: true,
        requireAdminApproval: true,
      },
      categories: [
        normalizeLeaveCategoryPolicyConfig({
          code: 'CL',
          name: 'Casual Leave',
          enabled: true,
          isPaid: true,
          annualEntitlement: 8,
          creditFrequency: 'quarterly',
          creditTiming: 'cycle_start',
          allocationFrequency: 'quarterly',
          carryForwardEnabled: false,
          encashable: true,
          isCustom: false,
        }),
      ],
      updatedAt: '2026-01-01T00:00:00.000Z',
      updatedBy: 'ADM_L4',
    };

    const [admA, mgrAssigned, mgrUnassigned, empA, empOther, superAdmin, admB] = await Promise.all([
      createAuthUser('l4_adm_a@test.com', { companyId: cid, employeeId: 'ADM_L4', role: 'admin', authVersion: 1 }),
      createAuthUser('l4_mgr_ok@test.com', { companyId: cid, employeeId: 'MGR_OK', role: 'manager', authVersion: 1 }),
      createAuthUser('l4_mgr_no@test.com', { companyId: cid, employeeId: 'MGR_NO', role: 'manager', authVersion: 1 }),
      createAuthUser('l4_emp_a@test.com', { companyId: cid, employeeId: 'EMP_L4_A', role: 'employee', authVersion: 1 }),
      createAuthUser('l4_emp_x@test.com', { companyId: cid, employeeId: 'EMP_L4_X', role: 'employee', authVersion: 1 }),
      createAuthUser('l4_sa@test.com', { role: 'super_admin', superAdminId: 'SA_L4', authVersion: 1 }),
      createAuthUser('l4_adm_b@test.com', { companyId: otherCid, employeeId: 'ADM_L4_B', role: 'admin', authVersion: 1 }),
    ]);

    await Promise.all([
      db.doc(`companies/${cid}`).set({
        id: cid,
        name: cid,
        status: 'Active',
        storageQuotaBytes: 10 * 1024 * 1024,
        storageUsedBytes: 0,
      }),
      db.doc(`companies/${otherCid}`).set({ id: otherCid, name: otherCid, status: 'Active' }),
      db.doc(`companies/${cid}/settings/leave_policy`).set(policy),
      db.doc(`companies/${cid}/settings/leave_policy/versions/v_l4_1`).set({
        versionId: 'v_l4_1',
        companyId: cid,
        effectiveFrom: '2026-01-01',
        changeReason: 'L4 test',
        createdAt: '2026-01-01T00:00:00.000Z',
        createdBy: 'ADM_L4',
        policy,
      }),
      db.doc(`companies/${cid}/settings/attendance`).set({ timezone: 'Asia/Kolkata', weeklyOffDays: [0, 6], holidays: [] }),
      db.doc(`companies/${cid}/employees/ADM_L4`).set({ companyId: cid, employeeId: 'ADM_L4', authUid: admA.localId, role: 'admin', status: 'Active', authVersion: 1 }),
      db.doc(`companies/${cid}/employees/MGR_OK`).set({ companyId: cid, employeeId: 'MGR_OK', authUid: mgrAssigned.localId, role: 'manager', status: 'Active', authVersion: 1 }),
      db.doc(`companies/${cid}/employees/MGR_NO`).set({ companyId: cid, employeeId: 'MGR_NO', authUid: mgrUnassigned.localId, role: 'manager', status: 'Active', authVersion: 1 }),
      db.doc(`companies/${cid}/employees/EMP_L4_A`).set({
        companyId: cid,
        employeeId: 'EMP_L4_A',
        authUid: empA.localId,
        role: 'employee',
        status: 'Active',
        joiningDate: '2025-01-01',
        managerEmployeeId: 'MGR_OK',
        authVersion: 1,
      }),
      db.doc(`companies/${cid}/employees/EMP_L4_X`).set({
        companyId: cid,
        employeeId: 'EMP_L4_X',
        authUid: empOther.localId,
        role: 'employee',
        status: 'Active',
        joiningDate: '2025-01-01',
        authVersion: 1,
      }),
      db.doc(`companies/${cid}/leave_ledger/CR_L4_A`).set({
        id: 'CR_L4_A',
        companyId: cid,
        employeeId: 'EMP_L4_A',
        categoryCode: 'CL',
        leaveYearKey: 'FY2026-27',
        periodKey: 'FY2026-27-Q3',
        txType: 'AUTO_CREDIT',
        daysDelta: 5,
        earnedDelta: 5,
        policyVersionId: 'v_l4_1',
        actorId: 'SYS',
        createdAt: '2026-10-01T00:00:00.000Z',
      }),
      db.doc(`companies/${cid}/leave_balances/EMP_L4_A`).set({
        companyId: cid,
        employeeId: 'EMP_L4_A',
        categories: {
          CL: {
            categoryCode: 'CL',
            categoryName: 'Casual Leave',
            annualEntitlement: 8,
            creditedTotal: 5,
            earnedToDate: 5,
            advancedUnearned: 0,
            used: 0,
            pendingReserved: 0,
            settlementReserved: 0,
            allocationReserved: 0,
            suspended: 0,
            carriedForwardIn: 0,
            carriedForwardOut: 0,
            expired: 0,
            settledDays: 0,
            available: 5,
            lopDays: 0,
            fractionalCarryRemainder: 0,
          },
        },
        casualLeave: { available: 5, total: 5, used: 0 },
      }),
    ]);

    // 1. Storage Rules verification
    const storageRules = fs.readFileSync(path.join(process.cwd(), 'storage.rules'), 'utf8');
    const [fsHost, fsPort] = process.env.FIRESTORE_EMULATOR_HOST.split(':');
    const [stHost, stPort] = process.env.FIREBASE_STORAGE_EMULATOR_HOST.split(':');
    const testEnv = await initializeTestEnvironment({
      projectId: process.env.GCLOUD_PROJECT || 'attendancemsir',
      firestore: { host: fsHost, port: Number(fsPort) },
      storage: { host: stHost, port: Number(stPort), rules: storageRules },
    });

    try {
      const empCtx = testEnv.authenticatedContext(empA.localId, {
        companyId: cid,
        employeeId: 'EMP_L4_A',
        role: 'employee',
        authVersion: 1,
      });
      const mgrOkCtx = testEnv.authenticatedContext(mgrAssigned.localId, {
        companyId: cid,
        employeeId: 'MGR_OK',
        role: 'manager',
        authVersion: 1,
      });
      const mgrNoCtx = testEnv.authenticatedContext(mgrUnassigned.localId, {
        companyId: cid,
        employeeId: 'MGR_NO',
        role: 'manager',
        authVersion: 1,
      });
      const admCtx = testEnv.authenticatedContext(admA.localId, {
        companyId: cid,
        employeeId: 'ADM_L4',
        role: 'admin',
        authVersion: 1,
      });
      const otherEmpCtx = testEnv.authenticatedContext(empOther.localId, {
        companyId: cid,
        employeeId: 'EMP_L4_X',
        role: 'employee',
        authVersion: 1,
      });
      const otherTenantCtx = testEnv.authenticatedContext(admB.localId, {
        companyId: otherCid,
        employeeId: 'ADM_L4_B',
        role: 'admin',
        authVersion: 1,
      });
      const saCtx = testEnv.authenticatedContext(superAdmin.localId, {
        role: 'super_admin',
        superAdminId: 'SA_L4',
        authVersion: 1,
      });

      const bucketUrl = `gs://${getAdminStorageBucket().name}`;
      const attPath = `companies/${cid}/leaves/EMP_L4_A/LATT-1/medical.pdf`;
      const pdfBytes = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52]); // %PDF-1.4

      // Invalid MIME rejected by Storage rules
      await assertFails(
        uploadBytes(ref(empCtx.storage(bucketUrl), `companies/${cid}/leaves/EMP_L4_A/LATT-1/bad.txt`), pdfBytes, {
          contentType: 'text/plain',
        })
      );
      // Cross-employee upload rejected
      await assertFails(
        uploadBytes(ref(otherEmpCtx.storage(bucketUrl), attPath), pdfBytes, { contentType: 'application/pdf' })
      );
      // Valid owner upload succeeds
      await assertSucceeds(
        uploadBytes(ref(empCtx.storage(bucketUrl), attPath), pdfBytes, { contentType: 'application/pdf' })
      );

      // Owner, assigned Manager, and Company Admin can read; unassigned Manager, other employee, cross-tenant, and Super Admin denied
      await assertSucceeds(getBytes(ref(empCtx.storage(bucketUrl), attPath)));
      await assertSucceeds(getBytes(ref(mgrOkCtx.storage(bucketUrl), attPath)));
      await assertSucceeds(getBytes(ref(admCtx.storage(bucketUrl), attPath)));
      await assertFails(getBytes(ref(mgrNoCtx.storage(bucketUrl), attPath)));
      await assertFails(getBytes(ref(otherEmpCtx.storage(bucketUrl), attPath)));
      await assertFails(getBytes(ref(otherTenantCtx.storage(bucketUrl), attPath)));
      await assertFails(getBytes(ref(saCtx.storage(bucketUrl), attPath)));

      // 2. Reserve + commit quota for attPath
      const resv = await reserveStorageQuota({
        db,
        companyId: cid,
        employeeId: 'EMP_L4_A',
        category: 'leaves',
        storagePath: attPath,
        expectedBytes: pdfBytes.byteLength,
      });
      await commitStorageReservation({
        db,
        companyId: cid,
        employeeId: 'EMP_L4_A',
        reservationId: resv.reservationId,
        storagePath: attPath,
      });
      const compAfterCommit = (await db.doc(`companies/${cid}`).get()).data();
      assert.equal(compAfterCommit?.storageUsedBytes, pdfBytes.byteLength);

      // 3. Backend submit_leave rejects spoofed paths & invalid metadata, accepts valid path
      const callAction = async (token, body) => {
        let status = 0;
        let payload = null;
        await approvalsHandler(
          {
            method: 'POST',
            query: {},
            headers: { authorization: `Bearer ${token}` },
            body,
          },
          {
            setHeader() {
              return this;
            },
            status(c) {
              status = c;
              return this;
            },
            send(raw) {
              payload = typeof raw === 'string' ? JSON.parse(raw) : raw;
              return this;
            },
            json(p) {
              payload = p;
              return this;
            },
          }
        );
        return { status, payload };
      };

      // Cross-tenant / other-employee path spoofing -> 403
      const spoof1 = await callAction(empA.idToken, {
        action: 'submit_leave',
        leaveType: 'Casual Leave',
        categoryCode: 'CL',
        fromDate: '2026-12-28',
        toDate: '2026-12-28',
        reason: 'Spoof test',
        attachmentName: 'medical.pdf',
        attachmentPath: `companies/${cid}/leaves/EMP_L4_X/LATT-1/medical.pdf`,
        attachmentContentType: 'application/pdf',
        attachmentSizeBytes: 8,
      });
      assert.equal(spoof1.status, 403);

      const spoofTenant = await callAction(empA.idToken, {
        action: 'submit_leave',
        leaveType: 'Casual Leave',
        categoryCode: 'CL',
        fromDate: '2026-12-28',
        toDate: '2026-12-28',
        reason: 'Cross-tenant spoof test',
        attachmentName: 'medical.pdf',
        attachmentPath: `companies/${otherCid}/leaves/EMP_L4_A/LATT-1/medical.pdf`,
        attachmentContentType: 'application/pdf',
        attachmentSizeBytes: 8,
      });
      assert.equal(spoofTenant.status, 403);

      // Invalid extension, MIME, size, and missing Storage object -> 400
      const badExt = await callAction(empA.idToken, {
        action: 'submit_leave',
        leaveType: 'Casual Leave',
        categoryCode: 'CL',
        fromDate: '2026-12-28',
        toDate: '2026-12-28',
        reason: 'Bad ext test',
        attachmentName: 'medical.exe',
        attachmentPath: attPath,
        attachmentContentType: 'application/pdf',
        attachmentSizeBytes: 8,
      });
      assert.equal(badExt.status, 400);

      const badMime = await callAction(empA.idToken, {
        action: 'submit_leave',
        leaveType: 'Casual Leave',
        categoryCode: 'CL',
        fromDate: '2026-12-28',
        toDate: '2026-12-28',
        reason: 'Bad mime test',
        attachmentName: 'medical.pdf',
        attachmentPath: attPath,
        attachmentContentType: 'text/plain',
        attachmentSizeBytes: 8,
      });
      assert.equal(badMime.status, 400);

      const badSize = await callAction(empA.idToken, {
        action: 'submit_leave',
        leaveType: 'Casual Leave',
        categoryCode: 'CL',
        fromDate: '2026-12-28',
        toDate: '2026-12-28',
        reason: 'Oversized metadata test',
        attachmentName: 'medical.pdf',
        attachmentPath: attPath,
        attachmentContentType: 'application/pdf',
        attachmentSizeBytes: 6 * 1024 * 1024,
      });
      assert.equal(badSize.status, 400);

      const missingObj = await callAction(empA.idToken, {
        action: 'submit_leave',
        leaveType: 'Casual Leave',
        categoryCode: 'CL',
        fromDate: '2026-12-28',
        toDate: '2026-12-28',
        reason: 'Missing Storage object test',
        attachmentName: 'ghost.pdf',
        attachmentPath: `companies/${cid}/leaves/EMP_L4_A/LATT-MISSING/ghost.pdf`,
        attachmentContentType: 'application/pdf',
        attachmentSizeBytes: 8,
      });
      assert.equal(missingObj.status, 400);

      // Valid submission (with tampered smaller client size) normalizes to actual Storage size
      const okSub = await callAction(empA.idToken, {
        action: 'submit_leave',
        leaveType: 'Casual Leave',
        categoryCode: 'CL',
        fromDate: '2026-12-28',
        toDate: '2026-12-28',
        reason: 'Doctor appointment',
        attachmentName: 'medical.pdf',
        attachmentPath: attPath,
        attachmentContentType: 'application/pdf',
        attachmentSizeBytes: 1,
      });
      assert.equal(okSub.status, 200);
      assert.equal(okSub.payload?.request?.attachmentPath, attPath);
      assert.equal(okSub.payload?.request?.attachmentSizeBytes, pdfBytes.byteLength);

      // 4. Cancel pending leave cleans up Storage object & releases quota
      const reqId = okSub.payload?.request?.id;
      const cancelRes = await callAction(empA.idToken, { action: 'cancel_leave', requestId: reqId });
      assert.equal(cancelRes.status, 200);

      const [stillExists] = await getAdminStorageBucket().file(attPath).exists();
      assert.equal(stillExists, false);
      const compAfterCancel = (await db.doc(`companies/${cid}`).get()).data();
      assert.equal(compAfterCancel?.storageUsedBytes, 0);

      // Duplicate cleanup is idempotent
      const dupDel = await deleteTenantStorageObject({
        db,
        companyId: cid,
        storagePath: attPath,
        actorId: 'EMP_L4_A',
        actorRole: 'employee',
      });
      assert.equal(dupDel.deleted, false);
      assert.equal(dupDel.releasedBytes, 0);
    } finally {
      await testEnv.cleanup();
    }
  }
);

test(
  'Phase L4 Stage 2A Emulator: Approved leave cancellation, partial/half-day/non-contiguous reversals, L3 lock, Comp Off, LOP/Perm/Special & RBAC',
  { skip: !hasIsolatedEmulator },
  async () => {
    const db = getAdminDb();
    const cid = 'C_L4_REV';
    const otherCid = 'C_L4_REV_OTHER';

    const testEnv = await initializeTestEnvironment({
      projectId: 'attendancemsir',
      firestore: {
        host: '127.0.0.1',
        port: 38080,
        rules: fs.readFileSync(path.resolve('firestore.rules'), 'utf8'),
      },
    });

    try {
      const policy = {
        companyId: cid,
        versionId: 'v_l4_rev_1',
        activeVersionId: 'v_l4_rev_1',
        effectiveFrom: '2026-01-01',
        leaveYearType: 'apr_mar',
        probationEnabled: false,
        probationMonths: 0,
        categories: [
          normalizeLeaveCategoryPolicyConfig({
            code: 'CL',
            name: 'Casual Leave',
            enabled: true,
            annualEntitlement: 12,
            creditFrequency: 'quarterly',
            creditTiming: 'cycle_start',
            allocationFrequency: 'quarterly',
            carryForwardEnabled: false,
            encashable: true,
            isCustom: false,
          }),
        ],
        updatedAt: '2026-01-01T00:00:00.000Z',
        updatedBy: 'ADM_REV',
      };

      const [admA, mgrOk, mgrNo, empA, empMgr, saUser, admB] = await Promise.all([
        createAuthUser('l4rev_adm@test.com', { companyId: cid, employeeId: 'ADM_REV', role: 'admin', authVersion: 1 }),
        createAuthUser('l4rev_mgrok@test.com', { companyId: cid, employeeId: 'MGR_REV_OK', role: 'manager', authVersion: 1 }),
        createAuthUser('l4rev_mgrno@test.com', { companyId: cid, employeeId: 'MGR_REV_NO', role: 'manager', authVersion: 1 }),
        createAuthUser('l4rev_emp@test.com', { companyId: cid, employeeId: 'EMP_REV', role: 'employee', authVersion: 1 }),
        createAuthUser('l4rev_empmgr@test.com', { companyId: cid, employeeId: 'EMP_MGR_REV', role: 'manager', authVersion: 1 }),
        createAuthUser('l4rev_sa@test.com', { role: 'super_admin', superAdminId: 'SA_REV', authVersion: 1 }),
        createAuthUser('l4rev_admb@test.com', { companyId: otherCid, employeeId: 'ADM_REV_B', role: 'admin', authVersion: 1 }),
      ]);

      await Promise.all([
        db.doc(`companies/${cid}`).set({ id: cid, name: cid, status: 'Active' }),
        db.doc(`companies/${otherCid}`).set({ id: otherCid, name: otherCid, status: 'Active' }),
        db.doc(`companies/${cid}/settings/leave_policy`).set(policy),
        db.doc(`companies/${cid}/settings/leave_policy/versions/v_l4_rev_1`).set({
          versionId: 'v_l4_rev_1',
          companyId: cid,
          effectiveFrom: '2026-01-01',
          changeReason: 'L4 Stage 2A test',
          createdAt: '2026-01-01T00:00:00.000Z',
          createdBy: 'ADM_REV',
          policy,
        }),
        db.doc(`companies/${cid}/settings/attendance`).set({ timezone: 'Asia/Kolkata', weeklyOffDays: [0, 6], holidays: [] }),
        db.doc(`companies/${cid}/employees/ADM_REV`).set({ companyId: cid, employeeId: 'ADM_REV', authUid: admA.localId, role: 'admin', status: 'Active', authVersion: 1 }),
        db.doc(`companies/${cid}/employees/MGR_REV_OK`).set({ companyId: cid, employeeId: 'MGR_REV_OK', authUid: mgrOk.localId, role: 'manager', status: 'Active', authVersion: 1 }),
        db.doc(`companies/${cid}/employees/MGR_REV_NO`).set({ companyId: cid, employeeId: 'MGR_REV_NO', authUid: mgrNo.localId, role: 'manager', status: 'Active', authVersion: 1 }),
        db.doc(`companies/${cid}/employees/EMP_REV`).set({
          companyId: cid,
          employeeId: 'EMP_REV',
          authUid: empA.localId,
          role: 'employee',
          status: 'Active',
          joiningDate: '2025-01-01',
          managerEmployeeId: 'MGR_REV_OK',
          authVersion: 1,
        }),
        db.doc(`companies/${cid}/employees/EMP_MGR_REV`).set({
          companyId: cid,
          employeeId: 'EMP_MGR_REV',
          authUid: empMgr.localId,
          role: 'manager',
          status: 'Active',
          joiningDate: '2025-01-01',
          managerEmployeeId: 'MGR_REV_OK',
          authVersion: 1,
        }),
        db.doc(`companies/${cid}/leave_ledger/CR_REV_1`).set({
          id: 'CR_REV_1',
          companyId: cid,
          employeeId: 'EMP_REV',
          categoryCode: 'CL',
          leaveYearKey: 'FY2026-27',
          periodKey: 'FY2026-27-Q3',
          txType: 'AUTO_CREDIT',
          daysDelta: 10,
          earnedDelta: 10,
          policyVersionId: 'v_l4_rev_1',
          actorId: 'SYS',
          createdAt: '2026-10-01T00:00:00.000Z',
        }),
        db.doc(`companies/${cid}/leave_balances/EMP_REV`).set({
          companyId: cid,
          employeeId: 'EMP_REV',
          permissionsRemaining: 2,
          permissionsTotal: 2,
          unpaidLeaveUsed: 0,
          specialLeaveUsed: 0,
          categories: {
            CL: {
              categoryCode: 'CL',
              categoryName: 'Casual Leave',
              annualEntitlement: 12,
              creditedTotal: 10,
              earnedToDate: 10,
              advancedUnearned: 0,
              used: 0,
              pendingReserved: 0,
              settlementReserved: 0,
              allocationReserved: 0,
              suspended: 0,
              carriedForwardIn: 0,
              carriedForwardOut: 0,
              expired: 0,
              settledDays: 0,
              available: 10,
              lopDays: 0,
              fractionalCarryRemainder: 0,
              creditedCycles: { 'FY2026-27-Q3': true },
            },
          },
          casualLeave: { available: 10, total: 10, used: 0 },
          updatedAt: '2026-10-01T00:00:00.000Z',
        }),
      ]);

      const callAction = async (token, body) => {
        let status = 0;
        let payload = null;
        await approvalsHandler(
          { method: 'POST', query: {}, headers: { authorization: `Bearer ${token}` }, body },
          {
            setHeader() { return this; },
            status(c) { status = c; return this; },
            send(raw) { payload = typeof raw === 'string' ? JSON.parse(raw) : raw; return this; },
            json(p) { payload = p; return this; },
          }
        );
        return { status, payload };
      };

      const submitAndApprove = async (subBody) => {
        const sub = await callAction(empA.idToken, { action: 'submit_leave', ...subBody });
        assert.equal(sub.status, 200, `submit failed: ${JSON.stringify(sub.payload)}`);
        const reqId = sub.payload.request.id;
        const apr = await callAction(mgrOk.idToken, { entity: 'leave', requestId: reqId, decision: 'Approved', remarks: 'Approved' });
        assert.equal(apr.status, 200, `approve failed: ${JSON.stringify(apr.payload)}`);
        return reqId;
      };

      // 1. Non-contiguous partial reversal + repeated partial reversal -> Reversed
      // 2026-12-21..2026-12-25 are Mon..Fri (5 working days)
      const multiId = await submitAndApprove({
        leaveType: 'Casual Leave',
        categoryCode: 'CL',
        fromDate: '2026-12-21',
        toDate: '2026-12-25',
        reason: '5-day trip',
      });
      let bal = (await db.doc(`companies/${cid}/leave_balances/EMP_REV`).get()).data();
      assert.equal(bal.categories.CL.available, 5);
      assert.equal(bal.categories.CL.used, 5);

      // Request non-contiguous cancellation: 2026-12-22 and 2026-12-24 (2 days)
      const reqPart1 = await callAction(empA.idToken, {
        action: 'request_leave_cancellation',
        requestId: multiId,
        selectedDates: ['2026-12-22', '2026-12-24'],
        reason: 'Working Tue and Thu',
      });
      assert.equal(reqPart1.status, 200);
      // Pending cancellation keeps status === 'Approved'
      assert.equal(reqPart1.payload.request.status, 'Approved');
      assert.equal(reqPart1.payload.request.cancellationStatus, 'Pending');
      assert.equal(isLeaveActiveOnDate(reqPart1.payload.request, '2026-12-22'), true);

      // RBAC & Security checks on review_leave_cancellation:
      // Unassigned manager -> 403
      assert.equal(
        (await callAction(mgrNo.idToken, { action: 'review_leave_cancellation', requestId: multiId, decision: 'Approved' })).status,
        403
      );
      // Super Admin -> 403
      assert.equal(
        (await callAction(saUser.idToken, { action: 'review_leave_cancellation', requestId: multiId, decision: 'Approved' })).status,
        403
      );
      // Cross-tenant admin -> 403
      assert.equal(
        (await callAction(admB.idToken, { action: 'review_leave_cancellation', requestId: multiId, decision: 'Approved' })).status,
        403
      );
      // Rejection without remarks -> 400
      assert.equal(
        (await callAction(mgrOk.idToken, { action: 'review_leave_cancellation', requestId: multiId, decision: 'Rejected', remarks: '' })).status,
        400
      );

      // Concurrent review_leave_cancellation -> exactly one 200, one 409
      const [c1, c2] = await Promise.all([
        callAction(mgrOk.idToken, { action: 'review_leave_cancellation', requestId: multiId, decision: 'Approved', remarks: 'OK' }),
        callAction(admA.idToken, { action: 'review_leave_cancellation', requestId: multiId, decision: 'Approved', remarks: 'OK' }),
      ]);
      assert.deepEqual([c1.status, c2.status].sort(), [200, 409]);

      const multiAfter1 = (await db.doc(`companies/${cid}/leave_requests/${multiId}`).get()).data();
      assert.equal(multiAfter1.status, 'Approved');
      assert.equal(multiAfter1.days, 3);
      assert.deepEqual(multiAfter1.approvedDates, ['2026-12-21', '2026-12-23', '2026-12-25']);
      assert.equal(isLeaveActiveOnDate(multiAfter1, '2026-12-22'), false);
      assert.equal(isLeaveActiveOnDate(multiAfter1, '2026-12-23'), true);

      bal = (await db.doc(`companies/${cid}/leave_balances/EMP_REV`).get()).data();
      assert.equal(bal.categories.CL.available, 7);
      assert.equal(bal.categories.CL.used, 3);
      assert.equal(bal.casualLeave.available, 7);

      // Second partial reversal for remaining 3 dates -> full Reversed
      const reqPart2 = await callAction(empA.idToken, {
        action: 'request_leave_cancellation',
        requestId: multiId,
        selectedDates: ['2026-12-21', '2026-12-23', '2026-12-25'],
        reason: 'Trip cancelled completely',
      });
      assert.equal(reqPart2.status, 200);
      const aprPart2 = await callAction(admA.idToken, {
        action: 'review_leave_cancellation',
        requestId: multiId,
        decision: 'Approved',
      });
      assert.equal(aprPart2.status, 200);
      assert.equal(aprPart2.payload.request.status, 'Reversed');
      assert.equal(aprPart2.payload.request.days, 0);
      assert.equal(aprPart2.payload.request.reversedDays, 5);
      assert.equal(isLeaveActiveOnDate(aprPart2.payload.request, '2026-12-21'), false);

      bal = (await db.doc(`companies/${cid}/leave_balances/EMP_REV`).get()).data();
      assert.equal(bal.categories.CL.available, 10);
      assert.equal(bal.categories.CL.used, 0);

      // 2. Half-day reversal on 1-day approved leave + Rejection preserves balances
      const oneDayId = await submitAndApprove({
        leaveType: 'Casual Leave',
        categoryCode: 'CL',
        fromDate: '2026-12-18',
        toDate: '2026-12-18',
        reason: '1 day leave',
      });
      // Request half-day cancellation & reject first
      assert.equal(
        (await callAction(empA.idToken, { action: 'request_leave_cancellation', requestId: oneDayId, mode: 'half_day', cancelDays: 0.5, reason: 'Half day work' })).status,
        200
      );
      const rejRes = await callAction(mgrOk.idToken, {
        action: 'review_leave_cancellation',
        requestId: oneDayId,
        decision: 'Rejected',
        remarks: 'Stay on full day leave',
      });
      assert.equal(rejRes.status, 200);
      assert.equal(rejRes.payload.request.status, 'Approved');
      assert.equal(rejRes.payload.request.cancellationStatus, 'Rejected');
      bal = (await db.doc(`companies/${cid}/leave_balances/EMP_REV`).get()).data();
      assert.equal(bal.categories.CL.available, 9);

      // Re-request half-day cancellation and approve -> 0.5 remaining
      assert.equal(
        (await callAction(empA.idToken, { action: 'request_leave_cancellation', requestId: oneDayId, mode: 'half_day', cancelDays: 0.5, reason: 'Confirmed half day' })).status,
        200
      );
      const aprHalf = await callAction(mgrOk.idToken, {
        action: 'review_leave_cancellation',
        requestId: oneDayId,
        decision: 'Approved',
      });
      assert.equal(aprHalf.status, 200);
      assert.equal(aprHalf.payload.request.status, 'Approved');
      assert.equal(aprHalf.payload.request.days, 0.5);
      bal = (await db.doc(`companies/${cid}/leave_balances/EMP_REV`).get()).data();
      assert.equal(bal.categories.CL.available, 9.5);
      assert.equal(bal.categories.CL.used, 0.5);

      // 3. Self-approval restriction (EMP_MGR_REV is role='manager', approves own? Blocked 403!)
      await db.doc(`companies/${cid}/leave_requests/LR_SELF_MGR`).set({
        id: 'LR_SELF_MGR',
        companyId: cid,
        employeeId: 'EMP_MGR_REV',
        leaveType: 'Unpaid Leave (LOP)',
        fromDate: '2026-12-17',
        toDate: '2026-12-17',
        days: 1,
        reason: 'Self test',
        status: 'Approved',
        appliedDate: '2026-12-10',
      });
      assert.equal(
        (await callAction(empMgr.idToken, { action: 'request_leave_cancellation', requestId: 'LR_SELF_MGR', reason: 'Cancel self' })).status,
        200
      );
      assert.equal(
        (await callAction(empMgr.idToken, { action: 'review_leave_cancellation', requestId: 'LR_SELF_MGR', decision: 'Approved' })).status,
        403
      );

      // 4. L3 Protection: Approved / Pending_Admin settlement proposal blocks reversal (409)
      await db.doc(`companies/${cid}/leave_settlement_proposals/SETTLE_FY2026-27-Q3_EMP_REV_CL`).set({
        id: 'SETTLE_FY2026-27-Q3_EMP_REV_CL',
        companyId: cid,
        employeeId: 'EMP_REV',
        categoryCode: 'CL',
        categoryName: 'Casual Leave',
        leaveYearKey: 'FY2026-27',
        periodKey: 'FY2026-27-Q3',
        periodStart: '2026-10-01',
        periodEnd: '2026-12-31',
        unusedDays: 9.5,
        payableDays: 0,
        processingDate: '2026-12-31',
        status: 'Pending_Admin',
        policyVersionId: 'v_l4_rev_1',
        createdAt: '2026-12-31T00:00:00.000Z',
        updatedAt: '2026-12-31T00:00:00.000Z',
      });
      const l3Blocked = await callAction(empA.idToken, {
        action: 'request_leave_cancellation',
        requestId: oneDayId,
        reason: 'Blocked by L3',
      });
      assert.equal(l3Blocked.status, 409);

      // 5. Comp Off restoration + duplicate prevention
      await db.doc(`companies/${cid}/comp_off_ledger/CO_L4_1`).set({
        id: 'CO_L4_1',
        companyId: cid,
        employeeId: 'EMP_REV',
        earnedDate: '2026-12-06',
        awardedAt: '2026-12-07T09:00:00.000Z',
        status: 'Available',
      });
      const coId = await submitAndApprove({
        leaveType: 'Compensatory Off',
        fromDate: '2026-12-16',
        toDate: '2026-12-16',
        reason: 'Comp off day',
      });
      let coDoc = (await db.doc(`companies/${cid}/comp_off_ledger/CO_L4_1`).get()).data();
      assert.equal(coDoc.status, 'Used');
      assert.equal(coDoc.usedLeaveRequestId, coId);

      // Partial Comp Off reversal rejected (400)
      assert.equal(
        (await callAction(empA.idToken, { action: 'request_leave_cancellation', requestId: coId, mode: 'half_day', cancelDays: 0.5, reason: 'Half comp off' })).status,
        400
      );
      assert.equal(
        (await callAction(empA.idToken, { action: 'request_leave_cancellation', requestId: coId, reason: 'Cancel comp off' })).status,
        200
      );
      const coRev = await callAction(mgrOk.idToken, { action: 'review_leave_cancellation', requestId: coId, decision: 'Approved' });
      assert.equal(coRev.status, 200);
      assert.equal(coRev.payload.request.status, 'Reversed');
      coDoc = (await db.doc(`companies/${cid}/comp_off_ledger/CO_L4_1`).get()).data();
      assert.equal(coDoc.status, 'Available');
      assert.equal(coDoc.usedLeaveRequestId, undefined);

      // 6. LOP, Permission, and Special Leave counter reconciliation
      const lopId = await submitAndApprove({ leaveType: 'Unpaid Leave (LOP)', fromDate: '2026-12-15', toDate: '2026-12-15', reason: 'LOP day' });
      const permId = await submitAndApprove({ category: 'Permission', leaveType: 'Official Permission (1-2 Hours)', fromDate: '2026-12-14', toDate: '2026-12-14', permissionTime: '10:00 AM - 11:00 AM', reason: 'Bank visit' });
      const specId = await submitAndApprove({ leaveType: 'Maternity/Paternity', fromDate: '2026-12-11', toDate: '2026-12-11', reason: 'Special leave' });

      bal = (await db.doc(`companies/${cid}/leave_balances/EMP_REV`).get()).data();
      assert.equal(bal.unpaidLeaveUsed, 1);
      assert.equal(bal.permissionsRemaining, 1);
      assert.equal(bal.specialLeaveUsed, 1);

      for (const id of [lopId, permId, specId]) {
        const reqC = await callAction(empA.idToken, { action: 'request_leave_cancellation', requestId: id, reason: 'Cancel counter test' });
        assert.equal(reqC.status, 200, `reqC ${id}: ${JSON.stringify(reqC.payload)}`);
        const revC = await callAction(admA.idToken, { action: 'review_leave_cancellation', requestId: id, decision: 'Approved' });
        assert.equal(revC.status, 200, `revC ${id}: ${JSON.stringify(revC.payload)}`);
      }

      bal = (await db.doc(`companies/${cid}/leave_balances/EMP_REV`).get()).data();
      assert.equal(bal.unpaidLeaveUsed, 0);
      assert.equal(bal.permissionsRemaining, 2);
      assert.equal(bal.specialLeaveUsed, 0);

      // 7. LOW Remediation: L3 ledger lock blocks legacy request without leaveYearKey
      await db.doc(`companies/${cid}/leave_requests/LR_LEGACY_NO_YEAR`).set({
        id: 'LR_LEGACY_NO_YEAR',
        companyId: cid,
        employeeId: 'EMP_REV',
        leaveType: 'Casual Leave',
        categoryCode: 'CL',
        fromDate: '2026-08-10',
        toDate: '2026-08-10',
        days: 1,
        reason: 'Legacy no leaveYearKey',
        status: 'Approved',
        appliedDate: '2026-08-01',
      });
      await db.doc(`companies/${cid}/leave_ledger/CF_OUT_LEGACY_TEST`).set({
        id: 'CF_OUT_LEGACY_TEST',
        companyId: cid,
        employeeId: 'EMP_REV',
        categoryCode: 'CL',
        leaveYearKey: 'FY2026-27',
        periodKey: 'FY2026-27-Q2',
        txType: 'CARRY_FORWARD_OUT',
        daysDelta: -2,
        policyVersionId: 'v_l4_rev_1',
        actorId: 'ADM_REV',
        createdAt: '2026-09-30T23:59:59.000Z',
      });
      const l3NoYearRes = await callAction(empA.idToken, {
        action: 'request_leave_cancellation',
        requestId: 'LR_LEGACY_NO_YEAR',
        reason: 'Should be blocked by L3 ledger',
      });
      assert.equal(l3NoYearRes.status, 409);

      // 8. MEDIUM Remediation: Unmigrated legacy tenant (no leave_policy, no categoryCode) restores casualLeave/sickLeave/earnedLeave without artificial ledger entries
      const legCid = 'C_L4_LEGACY';
      const [legAdm, legEmp] = await Promise.all([
        createAuthUser('l4leg_adm@test.com', { companyId: legCid, employeeId: 'ADM_LEG', role: 'admin', authVersion: 1 }),
        createAuthUser('l4leg_emp@test.com', { companyId: legCid, employeeId: 'EMP_LEG', role: 'employee', authVersion: 1 }),
      ]);
      await Promise.all([
        db.doc(`companies/${legCid}`).set({ id: legCid, name: legCid, status: 'Active' }),
        db.doc(`companies/${legCid}/settings/attendance`).set({ timezone: 'Asia/Kolkata', weeklyOffDays: [0, 6], holidays: [] }),
        db.doc(`companies/${legCid}/employees/ADM_LEG`).set({ companyId: legCid, employeeId: 'ADM_LEG', authUid: legAdm.localId, role: 'admin', status: 'Active', authVersion: 1 }),
        db.doc(`companies/${legCid}/employees/EMP_LEG`).set({ companyId: legCid, employeeId: 'EMP_LEG', authUid: legEmp.localId, role: 'employee', status: 'Active', joiningDate: '2025-01-01', authVersion: 1 }),
        db.doc(`companies/${legCid}/leave_balances/EMP_LEG`).set({
          companyId: legCid,
          employeeId: 'EMP_LEG',
          casualLeave: { available: 10, total: 12, used: 2 },
          sickLeave: { available: 7, total: 8, used: 1 },
          earnedLeave: { available: 15, total: 18, used: 3 },
        }),
        db.doc(`companies/${legCid}/leave_requests/LR_LEG_CL`).set({
          id: 'LR_LEG_CL', companyId: legCid, employeeId: 'EMP_LEG', leaveType: 'Casual Leave',
          fromDate: '2026-12-21', toDate: '2026-12-22', days: 2, reason: 'CL legacy', status: 'Approved', appliedDate: '2026-12-10',
        }),
        db.doc(`companies/${legCid}/leave_requests/LR_LEG_SL`).set({
          id: 'LR_LEG_SL', companyId: legCid, employeeId: 'EMP_LEG', leaveType: 'Sick Leave',
          fromDate: '2026-12-23', toDate: '2026-12-23', days: 1, reason: 'SL legacy', status: 'Approved', appliedDate: '2026-12-10',
        }),
        db.doc(`companies/${legCid}/leave_requests/LR_LEG_EL`).set({
          id: 'LR_LEG_EL', companyId: legCid, employeeId: 'EMP_LEG', leaveType: 'Earned Leave',
          fromDate: '2026-12-24', toDate: '2026-12-24', days: 1, reason: 'EL legacy', status: 'Approved', appliedDate: '2026-12-10',
        }),
      ]);

      for (const reqId of ['LR_LEG_CL', 'LR_LEG_SL', 'LR_LEG_EL']) {
        assert.equal((await callAction(legEmp.idToken, { action: 'request_leave_cancellation', requestId: reqId, reason: 'Legacy cancel' })).status, 200);
        assert.equal((await callAction(legAdm.idToken, { action: 'review_leave_cancellation', requestId: reqId, decision: 'Approved' })).status, 200);
        // Duplicate review rejected 409
        assert.equal((await callAction(legAdm.idToken, { action: 'review_leave_cancellation', requestId: reqId, decision: 'Approved' })).status, 409);
      }

      const legBal = (await db.doc(`companies/${legCid}/leave_balances/EMP_LEG`).get()).data();
      assert.equal(legBal.casualLeave.available, 12);
      assert.equal(legBal.casualLeave.used, 0);
      assert.equal(legBal.sickLeave.available, 8);
      assert.equal(legBal.sickLeave.used, 0);
      assert.equal(legBal.earnedLeave.available, 16);
      assert.equal(legBal.earnedLeave.used, 2);

      const legLedgerSnap = await db.collection(`companies/${legCid}/leave_ledger`).get();
      assert.equal(legLedgerSnap.size, 0, 'Unmigrated legacy tenant must not create artificial B5.2 ledger entries');
    } finally {
      await testEnv.cleanup();
    }
  }
);

test('Phase L4 Stage 2B Unit: Frontend approved leave cancellation & review wiring across authApi, AttendanceContext, Employee, Manager & Admin UIs', () => {
  const authApiSrc = fs.readFileSync(path.resolve('src/services/authApi.ts'), 'utf8');
  assert.match(authApiSrc, /export async function requestLeaveCancellationApi/);
  assert.match(authApiSrc, /action:\s*'request_leave_cancellation'/);
  assert.match(authApiSrc, /export async function reviewLeaveCancellationApi/);
  assert.match(authApiSrc, /action:\s*'review_leave_cancellation'/);

  const ctxSrc = fs.readFileSync(path.resolve('src/context/AttendanceContext.tsx'), 'utf8');
  assert.match(ctxSrc, /requestLeaveCancellation:\s*\(/);
  assert.match(ctxSrc, /reviewLeaveCancellation:\s*\(/);
  assert.match(ctxSrc, /await refreshLeaveBalancesAndLedger\(\)/);

  const empPageSrc = fs.readFileSync(path.resolve('src/pages/LeaveManagementPage.tsx'), 'utf8');
  assert.match(empPageSrc, /Request Cancellation/);
  assert.match(empPageSrc, /Cancellation Pending/);
  assert.match(empPageSrc, /case 'Reversed':/);
  assert.match(empPageSrc, /Select Dates/);
  assert.match(empPageSrc, /Half-Day \(0\.5d\)/);

  const mgrPageSrc = fs.readFileSync(path.resolve('src/pages/ManagerDashboardPage.tsx'), 'utf8');
  assert.match(mgrPageSrc, /Approved Leave Cancellation Requests/);
  assert.match(mgrPageSrc, /type:\s*'leave_cancellation'/);
  assert.match(mgrPageSrc, /await reviewLeaveCancellation\(/);
  assert.match(mgrPageSrc, /pendingLeaveCancellationsCount = pendingLeaveCancellations\.length/);
  assert.match(mgrPageSrc, /totalPendingActionCount\s*=[\s\S]*pendingLeaveCancellationsCount/);
  assert.match(mgrPageSrc, /pendingLeaveCancellationsCount > 0\) parts\.push\(`\$\{pendingLeaveCancellationsCount\} Cancel`\)/);
  assert.match(mgrPageSrc, /pendingLeaveCancellations\.map\(\(req\)[\s\S]*req\.attachmentPath[\s\S]*openLeaveAttachmentFile\(req\.attachmentPath!\)/);

  const admPageSrc = fs.readFileSync(path.resolve('src/pages/AdminApprovalsPage.tsx'), 'utf8');
  assert.match(admPageSrc, /Approved Leave Cancellation Requests/);
  assert.match(admPageSrc, /Approve Reversal/);
  assert.match(admPageSrc, /await reviewLeaveCancellation\(/);
});
