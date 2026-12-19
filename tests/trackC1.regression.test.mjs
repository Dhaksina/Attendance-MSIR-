import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  setDoc,
  where,
} from 'firebase/firestore';
import { deleteObject, getBytes, ref, uploadBytes } from 'firebase/storage';
import jitiFactory from 'jiti';

const jiti = jitiFactory(import.meta.url, { interopDefault: true });

const claimsDefaults = jiti('../src/utils/claimsDefaults.ts');
const claimsStorage = jiti('../src/services/claimsStorageService.ts');
const claimsValidation = jiti('../src/utils/claimsValidation.ts');

test('CLM-04 Unit: Fail-closed entitlement defaults & read-only Settings UI', async () => {
  const def = claimsDefaults.buildDefaultEntitlement('TEST_CO');
  assert.equal(def.packageType, 'HRMS Standard');
  assert.equal(def.claimsEnabled, false);

  const dbSrc = fs.readFileSync('src/services/claimsDbService.ts', 'utf8');
  assert.equal(dbSrc.includes('saveCompanyEntitlement'), false);
  assert.equal(dbSrc.includes('localStorage.setItem'), false);
  assert.equal(dbSrc.includes('safeSetDoc'), false);

  const settingsPageSrc = fs.readFileSync('src/pages/ClaimsSettingsPage.tsx', 'utf8');
  assert.equal(settingsPageSrc.includes('updatePackageEntitlement'), false);
  assert.equal(settingsPageSrc.includes('Read-Only'), true);
});

test('CLM-03 Unit: Immutable managerEmployeeId usage & IST date consistency across all Claims files', () => {
  const contextSrc = fs.readFileSync('src/context/ClaimsContext.tsx', 'utf8');
  assert.equal(contextSrc.includes('isEmployeeAssignedToManager(user.manager'), false);
  assert.equal(contextSrc.includes('user?.managerEmployeeId'), true);

  const claimsFiles = [
    'src/components/claims/ClaimBuilderModal.tsx',
    'src/context/ClaimsContext.tsx',
    'src/pages/ClaimsPortalPage.tsx',
    'src/pages/ClaimsSettingsPage.tsx',
    'src/services/claimsDbService.ts',
    'src/services/claimsStorageService.ts',
    'src/utils/claimsDefaults.ts',
    'src/utils/claimsValidation.ts',
  ];
  for (const f of claimsFiles) {
    const content = fs.readFileSync(f, 'utf8');
    assert.equal(
      content.includes("toISOString().split('T')[0]"),
      false,
      `Unsafe UTC toISOString date slice found in ${f}`
    );
  }

  // Verify IST deadline enforcement across UTC midnight rollover
  const settings = claimsDefaults.buildDefaultClaimsSettings('TEST_CO');
  // Nov 2026 claim -> deadline Dec 3, 2026 23:59:59 IST = Dec 3 18:29:59 UTC
  const beforeIstMidnight = new Date('2026-12-03T18:25:00.000Z'); // Dec 3, 23:55 IST
  const afterIstMidnight = new Date('2026-12-03T18:35:00.000Z'); // Dec 4, 00:05 IST

  const okCheck = claimsValidation.checkSubmissionDeadline(
    '2026-11',
    'EMP1',
    settings,
    beforeIstMidnight
  );
  assert.equal(okCheck.canSubmit, true);
  assert.equal(okCheck.isPastDeadline, false);

  const lateBlocked = claimsValidation.checkSubmissionDeadline(
    '2026-11',
    'EMP1',
    settings,
    afterIstMidnight
  );
  assert.equal(lateBlocked.canSubmit, false);
  assert.equal(lateBlocked.isPastDeadline, true);

  // Exception valid on 2026-12-04 IST
  settings.lateSubmissionExceptions.push({
    id: 'EXC1',
    employeeId: 'EMP1',
    employeeName: 'Emp One',
    claimMonth: '2026-11',
    extendedUntilDate: '2026-12-04',
    reason: 'Field delay',
    authorizedBy: 'ADMIN',
    authorizedAt: '2026-12-04T00:01:00Z',
  });
  const lateAllowed = claimsValidation.checkSubmissionDeadline(
    '2026-11',
    'EMP1',
    settings,
    afterIstMidnight
  );
  assert.equal(lateAllowed.canSubmit, true);
  assert.equal(lateAllowed.isLateSubmission, true);
});

test('CLM-07 Unit: Receipt MIME/extension/5MB validation & zero unsafe inline base64 fallback', async () => {
  const storageSrc = fs.readFileSync('src/services/claimsStorageService.ts', 'utf8');
  assert.equal(storageSrc.includes('readFileAsDataUrl'), false);
  assert.equal(storageSrc.includes('inline-fallback'), false);

  assert.equal(
    claimsStorage.validateReceiptFile({ name: 'bill.jpg', type: 'image/jpeg', size: 1024 }).valid,
    true
  );
  assert.equal(
    claimsStorage.validateReceiptFile({ name: 'bill.png', type: 'image/png', size: 1024 }).valid,
    true
  );
  assert.equal(
    claimsStorage.validateReceiptFile({ name: 'bill.webp', type: 'image/webp', size: 1024 }).valid,
    true
  );
  assert.equal(
    claimsStorage.validateReceiptFile({ name: 'bill.pdf', type: 'application/pdf', size: 1024 })
      .valid,
    true
  );

  // Disallowed MIME / extension / empty / > 5MB
  assert.equal(
    claimsStorage.validateReceiptFile({ name: 'xss.svg', type: 'image/svg+xml', size: 512 }).valid,
    false
  );
  assert.equal(
    claimsStorage.validateReceiptFile({ name: 'page.html', type: 'text/html', size: 512 }).valid,
    false
  );
  assert.equal(
    claimsStorage.validateReceiptFile({ name: 'empty.pdf', type: 'application/pdf', size: 0 }).valid,
    false
  );
  assert.equal(
    claimsStorage.validateReceiptFile({
      name: 'huge.pdf',
      type: 'application/pdf',
      size: 5 * 1024 * 1024 + 1,
    }).valid,
    false
  );

  // Fails safely when claimsEnabled === false
  await assert.rejects(
    () =>
      claimsStorage.uploadClaimReceiptFile({
        companyId: 'MSIR',
        employeeId: 'EMP1',
        claimId: 'C1',
        expenseId: 'E1',
        file: { name: 'bill.pdf', type: 'application/pdf', size: 1024 },
        uploadedBy: 'EMP1',
        claimsEnabled: false,
      }),
    /disabled/i
  );

  // Fails safely when Firebase Storage is unavailable (not silently writing data URL)
  await assert.rejects(
    () =>
      claimsStorage.uploadClaimReceiptFile({
        companyId: 'MSIR',
        employeeId: 'EMP1',
        claimId: 'C1',
        expenseId: 'E1',
        file: { name: 'bill.pdf', type: 'application/pdf', size: 1024 },
        uploadedBy: 'EMP1',
        claimsEnabled: true,
      }),
    /Storage is unavailable|not configured/i
  );
});

test('CLM-02/04/06/07 Emulator Rules: Role-scoped Firestore reads, entitlement lock, cross-company isolation & Storage security', async (t) => {
  if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.STORAGE_EMULATOR_HOST) {
    t.skip('Firestore/Storage Emulators not active');
    return;
  }

  const projectId = process.env.FIREBASE_PROJECT_ID || process.env.GCLOUD_PROJECT || 'attendancemsir';
  const fsRaw = process.env.FIRESTORE_EMULATOR_HOST;
  const stRaw = process.env.FIREBASE_STORAGE_EMULATOR_HOST || process.env.STORAGE_EMULATOR_HOST;
  const fsUrl = new URL(fsRaw.includes('://') ? fsRaw : `http://${fsRaw}`);
  const stUrl = new URL(stRaw.includes('://') ? stRaw : `http://${stRaw}`);

  const testEnv = await initializeTestEnvironment({
    projectId,
    firestore: {
      host: fsUrl.hostname,
      port: Number(fsUrl.port),
      rules: fs.readFileSync('firestore.rules', 'utf8'),
    },
    storage: {
      host: stUrl.hostname,
      port: Number(stUrl.port),
      rules: fs.readFileSync('storage.rules', 'utf8'),
    },
  });

  try {
  await testEnv.clearFirestore();

  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();

    // Enabled company compA
    await setDoc(doc(db, 'companies/compA'), {
      companyId: 'compA',
      packageType: 'HRMS + Claims',
      claimsEnabled: true,
    });
    // Enabled company compB (for cross-company isolation)
    await setDoc(doc(db, 'companies/compB'), {
      companyId: 'compB',
      packageType: 'HRMS + Claims',
      claimsEnabled: true,
    });
    // Disabled company compDis (HRMS Standard)
    await setDoc(doc(db, 'companies/compDis'), {
      companyId: 'compDis',
      packageType: 'HRMS Standard',
      claimsEnabled: false,
    });

    // compA members
    await setDoc(doc(db, 'companies/compA/employees/ADMIN'), {
      employeeId: 'ADMIN',
      authUid: 'u-adminA',
      role: 'admin',
      status: 'Active',
    });
    await setDoc(doc(db, 'companies/compA/employees/MGR1'), {
      employeeId: 'MGR1',
      authUid: 'u-mgr1',
      role: 'manager',
      status: 'Active',
      managerEmployeeId: null,
    });
    await setDoc(doc(db, 'companies/compA/employees/EMP1'), {
      employeeId: 'EMP1',
      authUid: 'u-emp1',
      role: 'employee',
      status: 'Active',
      managerEmployeeId: 'MGR1',
    });
    await setDoc(doc(db, 'companies/compA/employees/EMP2'), {
      employeeId: 'EMP2',
      authUid: 'u-emp2',
      role: 'employee',
      status: 'Active',
      managerEmployeeId: null, // unassigned to MGR1
    });
    await setDoc(doc(db, 'companies/compA/employees/INACT'), {
      employeeId: 'INACT',
      authUid: 'u-inact',
      role: 'employee',
      status: 'Inactive',
      managerEmployeeId: 'MGR1',
    });

    // compB & compDis members
    await setDoc(doc(db, 'companies/compB/employees/ADMIN_B'), {
      employeeId: 'ADMIN_B',
      authUid: 'u-adminB',
      role: 'admin',
      status: 'Active',
    });
    await setDoc(doc(db, 'companies/compDis/employees/EMP_D'), {
      employeeId: 'EMP_D',
      authUid: 'u-empD',
      role: 'employee',
      status: 'Active',
    });
    await setDoc(doc(db, 'companies/compDis/employees/ADMIN_D'), {
      employeeId: 'ADMIN_D',
      authUid: 'u-adminD',
      role: 'admin',
      status: 'Active',
    });

    // compA claims + revisions + audit_logs
    for (const [cid, eid, mgr] of [
      ['C_EMP1', 'EMP1', 'MGR1'],
      ['C_EMP2', 'EMP2', null],
      ['C_MGR1', 'MGR1', null],
    ]) {
      await setDoc(doc(db, `companies/compA/claims/${cid}`), {
        id: cid,
        companyId: 'compA',
        employeeId: eid,
        managerEmployeeId: mgr,
        status: 'Submitted',
      });
      await setDoc(doc(db, `companies/compA/claims/${cid}/revisions/v1`), {
        version: 1,
        claimId: cid,
      });
      await setDoc(doc(db, `companies/compA/claims/${cid}/audit_logs/A1`), {
        id: 'A1',
        claimId: cid,
      });
    }

    // advances, payments, site allowance runs in compA + compB + compDis
    await setDoc(doc(db, 'companies/compA/advances/ADV1'), {
      id: 'ADV1',
      employeeId: 'EMP1',
      managerEmployeeId: 'MGR1',
      issuedAmount: 5000,
    });
    await setDoc(doc(db, 'companies/compA/advances/ADV2'), {
      id: 'ADV2',
      employeeId: 'EMP2',
      managerEmployeeId: null,
      issuedAmount: 3000,
    });
    await setDoc(doc(db, 'companies/compA/claim_payments/PAY1'), {
      id: 'PAY1',
      employeeId: 'EMP1',
      managerEmployeeId: 'MGR1',
      amountPaid: 1200,
    });
    await setDoc(doc(db, 'companies/compA/claim_payments/PAY2'), {
      id: 'PAY2',
      employeeId: 'EMP2',
      managerEmployeeId: null,
      amountPaid: 800,
    });
    await setDoc(doc(db, 'companies/compA/site_allowance_runs/RUN1'), {
      id: 'RUN1',
      employeeId: 'EMP1',
      managerEmployeeId: 'MGR1',
      totalAmount: 2500,
    });
    await setDoc(doc(db, 'companies/compA/site_allowance_runs/RUN2'), {
      id: 'RUN2',
      employeeId: 'EMP2',
      managerEmployeeId: null,
      totalAmount: 2000,
    });
    await setDoc(doc(db, 'companies/compB/claims/C_B'), {
      id: 'C_B',
      companyId: 'compB',
      employeeId: 'EMP_B',
    });
    await setDoc(doc(db, 'companies/compDis/claims/C_D'), {
      id: 'C_D',
      companyId: 'compDis',
      employeeId: 'EMP_D',
    });
  });

  const emp1Ctx = testEnv.authenticatedContext('u-emp1', {
    companyId: 'compA',
    employeeId: 'EMP1',
    role: 'employee',
  });
  const mgr1Ctx = testEnv.authenticatedContext('u-mgr1', {
    companyId: 'compA',
    employeeId: 'MGR1',
    role: 'manager',
  });
  const adminACtx = testEnv.authenticatedContext('u-adminA', {
    companyId: 'compA',
    employeeId: 'ADMIN',
    role: 'admin',
  });
  const adminBCtx = testEnv.authenticatedContext('u-adminB', {
    companyId: 'compB',
    employeeId: 'ADMIN_B',
    role: 'admin',
  });
  const empDisCtx = testEnv.authenticatedContext('u-empD', {
    companyId: 'compDis',
    employeeId: 'EMP_D',
    role: 'employee',
  });
  const adminDisCtx = testEnv.authenticatedContext('u-adminD', {
    companyId: 'compDis',
    employeeId: 'ADMIN_D',
    role: 'admin',
  });
  const inactCtx = testEnv.authenticatedContext('u-inact', {
    companyId: 'compA',
    employeeId: 'INACT',
    role: 'employee',
  });

  const emp1Db = emp1Ctx.firestore();
  const mgr1Db = mgr1Ctx.firestore();
  const adminADb = adminACtx.firestore();
  const adminBDb = adminBCtx.firestore();
  const empDisDb = empDisCtx.firestore();
  const adminDisDb = adminDisCtx.firestore();

  // 1. Employee scoped reads: self allowed, other employee & unscoped query denied, writes denied
  await assertSucceeds(getDocs(query(collection(emp1Db, 'companies/compA/claims'), where('employeeId', '==', 'EMP1'))));
  await assertSucceeds(getDoc(doc(emp1Db, 'companies/compA/claims/C_EMP1/revisions/v1')));
  await assertSucceeds(getDoc(doc(emp1Db, 'companies/compA/claims/C_EMP1/audit_logs/A1')));
  await assertSucceeds(getDocs(query(collection(emp1Db, 'companies/compA/advances'), where('employeeId', '==', 'EMP1'))));
  await assertSucceeds(getDocs(query(collection(emp1Db, 'companies/compA/claim_payments'), where('employeeId', '==', 'EMP1'))));
  await assertSucceeds(getDocs(query(collection(emp1Db, 'companies/compA/site_allowance_runs'), where('employeeId', '==', 'EMP1'))));

  await assertFails(getDocs(collection(emp1Db, 'companies/compA/claims')));
  await assertFails(getDoc(doc(emp1Db, 'companies/compA/claims/C_EMP2')));
  await assertFails(getDoc(doc(emp1Db, 'companies/compA/claims/C_EMP2/revisions/v1')));
  await assertFails(getDoc(doc(emp1Db, 'companies/compA/claims/C_EMP2/audit_logs/A1')));
  await assertFails(getDoc(doc(emp1Db, 'companies/compA/advances/ADV2')));
  await assertFails(getDoc(doc(emp1Db, 'companies/compA/claim_payments/PAY2')));
  await assertFails(getDoc(doc(emp1Db, 'companies/compA/site_allowance_runs/RUN2')));
  await assertFails(setDoc(doc(emp1Db, 'companies/compA/claims/C_EMP1'), { status: 'Approved' }));

  // 2. Manager scoped reads: own + assigned EMP1 allowed across all collections; unassigned EMP2 denied
  await assertSucceeds(
    getDocs(query(collection(mgr1Db, 'companies/compA/claims'), where('employeeId', 'in', ['MGR1', 'EMP1'])))
  );
  await assertSucceeds(getDoc(doc(mgr1Db, 'companies/compA/claims/C_EMP1/revisions/v1')));
  await assertSucceeds(getDoc(doc(mgr1Db, 'companies/compA/claims/C_EMP1/audit_logs/A1')));
  await assertSucceeds(getDoc(doc(mgr1Db, 'companies/compA/advances/ADV1')));
  await assertSucceeds(getDoc(doc(mgr1Db, 'companies/compA/claim_payments/PAY1')));
  await assertSucceeds(getDoc(doc(mgr1Db, 'companies/compA/site_allowance_runs/RUN1')));

  await assertFails(getDoc(doc(mgr1Db, 'companies/compA/claims/C_EMP2')));
  await assertFails(getDoc(doc(mgr1Db, 'companies/compA/claims/C_EMP2/revisions/v1')));
  await assertFails(getDoc(doc(mgr1Db, 'companies/compA/advances/ADV2')));
  await assertFails(getDoc(doc(mgr1Db, 'companies/compA/claim_payments/PAY2')));
  await assertFails(getDoc(doc(mgr1Db, 'companies/compA/site_allowance_runs/RUN2')));

  // 3. Cross-company denial & Company Admin cannot modify company entitlement or write claims directly
  await assertSucceeds(getDocs(collection(adminADb, 'companies/compA/claims')));
  await assertFails(getDocs(collection(adminBDb, 'companies/compA/claims')));
  await assertFails(setDoc(doc(adminADb, 'companies/compA/claims/C_NEW'), { status: 'Draft' }));
  await assertFails(
    setDoc(doc(adminADb, 'companies/compA'), { claimsEnabled: false, packageType: 'HRMS Standard' }, { merge: true })
  );

  // 4. Disabled Claims entitlement & D5 settings write-lock block direct Firestore writes even for Admin
  await assertFails(getDoc(doc(empDisDb, 'companies/compDis/claims/C_D')));
  await assertFails(getDocs(collection(adminDisDb, 'companies/compDis/claims')));
  await assertFails(
    setDoc(doc(adminDisDb, 'companies/compDis/claims_settings/config'), { companyId: 'compDis' })
  );
  await assertFails(
    setDoc(doc(adminADb, 'companies/compA/claims_settings/config'), { ownBikeRatePerKm: 999 })
  );

  // 5. Storage Receipt Security Rules (MIME, 5MB cap, overwrite/delete blocked, manager scope, disabled company blocked)
  const validPng = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const emp1St = emp1Ctx.storage();
  const mgr1St = mgr1Ctx.storage();
  const adminBSt = adminBCtx.storage();
  const empDisSt = empDisCtx.storage();
  const inactSt = inactCtx.storage();

  const emp1Path = 'companies/compA/claims/EMP1/C_EMP1/EXP1/rec1.png';
  await assertSucceeds(uploadBytes(ref(emp1St, emp1Path), validPng, { contentType: 'image/png' }));
  // Cannot overwrite or delete uploaded receipt
  await assertFails(uploadBytes(ref(emp1St, emp1Path), validPng, { contentType: 'image/png' }));
  await assertFails(deleteObject(ref(emp1St, emp1Path)));
  // Disallowed MIME type
  await assertFails(
    uploadBytes(ref(emp1St, 'companies/compA/claims/EMP1/C_EMP1/EXP1/bad.svg'), validPng, {
      contentType: 'image/svg+xml',
    })
  );
  // Exceeds 5 MB
  const over5Mb = new Uint8Array(5 * 1024 * 1024 + 10);
  await assertFails(
    uploadBytes(ref(emp1St, 'companies/compA/claims/EMP1/C_EMP1/EXP1/big.pdf'), over5Mb, {
      contentType: 'application/pdf',
    })
  );
  // Manager can read assigned EMP1 receipt, cross-company & unassigned denied
  await assertSucceeds(getBytes(ref(mgr1St, emp1Path)));
  await assertFails(getBytes(ref(adminBSt, emp1Path)));
  await assertFails(getBytes(ref(mgr1St, 'companies/compA/claims/EMP2/C_EMP2/EXP1/rec2.png')));
  // Inactive & disabled company uploads denied
  await assertFails(
    uploadBytes(ref(inactSt, 'companies/compA/claims/INACT/C_INACT/EXP1/rec.png'), validPng, {
      contentType: 'image/png',
    })
  );
  await assertFails(
    uploadBytes(ref(empDisSt, 'companies/compDis/claims/EMP_D/C_D/EXP1/rec.png'), validPng, {
      contentType: 'image/png',
    })
  );

  } finally {
    await testEnv.cleanup();
  }
});
