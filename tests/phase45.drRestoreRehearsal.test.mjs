import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });
const { getAdminDb, getAdminStorageBucket } = jiti('../api/_lib/firebaseAdmin.ts');
const { reconcileLeaveCategoryBalance } = jiti('../src/utils/leavePolicyEngine.ts');

const hasIsolatedEmulator =
  process.env.FIRESTORE_EMULATOR_HOST === '127.0.0.1:38080' &&
  process.env.FIREBASE_AUTH_EMULATOR_HOST === '127.0.0.1:39099' &&
  process.env.FIREBASE_STORAGE_EMULATOR_HOST === '127.0.0.1:39199';

const SAMPLE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

test('Phase 4.5 DR Rehearsal: Isolated Firestore & Storage backup, accidental deletion, selective restore, and security verification', async (t) => {
  if (!hasIsolatedEmulator) {
    t.skip('Requires isolated emulator (38080/39099/39199)');
    return;
  }

  const db = getAdminDb();
  const bucket = getAdminStorageBucket();

  // 1. Seed synthetic multi-tenant data (DR_ALPHA & DR_BETA)
  await db.doc('companies/DR_ALPHA').set({ name: 'DR Alpha', status: 'Active' });
  await db.doc('companies/DR_BETA').set({ name: 'DR Beta', status: 'Active' });

  await db.doc('companies/DR_ALPHA/employees/DR_EMP1').set({
    employeeId: 'DR_EMP1',
    companyId: 'DR_ALPHA',
    fullName: 'DR Employee 1',
    role: 'employee',
    status: 'Active',
    authUid: 'uid-dr-emp1',
    authVersion: 1,
  });
  await db.doc('companies/DR_BETA/employees/DR_B_EMP1').set({
    employeeId: 'DR_B_EMP1',
    companyId: 'DR_BETA',
    fullName: 'DR Beta Employee 1',
    role: 'employee',
    status: 'Active',
    authUid: 'uid-dr-b-emp1',
    authVersion: 1,
  });

  const policyVersionDoc = {
    versionId: 'v_dr_1',
    companyId: 'DR_ALPHA',
    effectiveFrom: '2027-01-01',
    changeReason: 'DR baseline policy',
    policy: {
      companyId: 'DR_ALPHA',
      activeVersionId: 'v_dr_1',
      effectiveFrom: '2027-01-01',
      leaveYearType: 'apr_mar',
      leaveYearStartMonth: 4,
      leaveYearStartDay: 1,
    },
    createdAt: '2027-01-01T00:00:00Z',
    createdBy: 'DR_ADMIN',
  };
  const ledgerEntry = {
    id: 'CREDIT_FY2026-27-Q4_DR_EMP1_CL',
    companyId: 'DR_ALPHA',
    employeeId: 'DR_EMP1',
    categoryCode: 'CL',
    leaveYearKey: 'FY2026-27',
    periodKey: 'FY2026-27-Q4',
    txType: 'AUTO_CREDIT',
    daysDelta: 2,
    earnedDelta: 2,
    policyVersionId: 'v_dr_1',
    actorId: 'SYS',
    createdAt: '2027-01-01T00:00:00Z',
  };
  const balDoc = {
    companyId: 'DR_ALPHA',
    employeeId: 'DR_EMP1',
    categories: { CL: { available: 2, creditedTotal: 2 } },
    casualLeave: { available: 2, total: 2, used: 0 },
  };
  const staleLock = {
    id: '_lock_company',
    companyId: 'DR_ALPHA',
    ownerExecId: 'PRE_CRASH_EXEC',
    status: 'running',
    lockedUntilMs: Date.now() + 60_000,
  };

  await db.doc('companies/DR_ALPHA/settings/leave_policy/versions/v_dr_1').set(policyVersionDoc);
  await db.doc(`companies/DR_ALPHA/leave_ledger/${ledgerEntry.id}`).set(ledgerEntry);
  await db.doc('companies/DR_ALPHA/leave_balances/DR_EMP1').set(balDoc);
  await db.doc('companies/DR_ALPHA/leave_credit_runs/_lock_company').set(staleLock);

  const storagePath = 'companies/DR_ALPHA/branding/logo.png';
  const expectedSha256 = crypto.createHash('sha256').update(SAMPLE_PNG).digest('hex');
  await bucket.file(storagePath).save(SAMPLE_PNG, { contentType: 'image/png' });

  // 2. Capture synthetic backup snapshot of DR_ALPHA
  const snapshot = {
    policyVersion: (await db.doc('companies/DR_ALPHA/settings/leave_policy/versions/v_dr_1').get()).data(),
    ledger: (await db.doc(`companies/DR_ALPHA/leave_ledger/${ledgerEntry.id}`).get()).data(),
    balance: (await db.doc('companies/DR_ALPHA/leave_balances/DR_EMP1').get()).data(),
    storageBytes: (await bucket.file(storagePath).download())[0],
  };

  // 3. Simulate accidental deletion of DR_ALPHA + a newer legitimate write on DR_BETA
  await db.doc(`companies/DR_ALPHA/leave_ledger/${ledgerEntry.id}`).delete();
  await db.doc('companies/DR_ALPHA/leave_balances/DR_EMP1').delete();
  await bucket.file(storagePath).delete();
  await db.doc('companies/DR_BETA/leave_balances/DR_B_EMP1').set({
    companyId: 'DR_BETA',
    employeeId: 'DR_B_EMP1',
    casualLeave: { available: 5, total: 5, used: 0 },
    newerPostBackupMarker: true,
  });

  assert.equal((await db.doc(`companies/DR_ALPHA/leave_ledger/${ledgerEntry.id}`).get()).exists, false);
  assert.equal((await bucket.file(storagePath).exists())[0], false);

  // 4. Selective restore of DR_ALPHA only + stale lock cleanup
  await db.doc('companies/DR_ALPHA/settings/leave_policy/versions/v_dr_1').set(snapshot.policyVersion);
  await db.doc(`companies/DR_ALPHA/leave_ledger/${ledgerEntry.id}`).set(snapshot.ledger);
  await db.doc('companies/DR_ALPHA/leave_balances/DR_EMP1').set(snapshot.balance);
  await db.doc('companies/DR_ALPHA/leave_credit_runs/_lock_company').set(
    { status: 'released', lockedUntilMs: 0 },
    { merge: true }
  );
  await bucket.file(storagePath).save(snapshot.storageBytes, { contentType: 'image/png' });

  // 5. Verify integrity, checksums, non-overwrite of DR_BETA, and Firestore security rules
  const restoredLedger = (await db.doc(`companies/DR_ALPHA/leave_ledger/${ledgerEntry.id}`).get()).data();
  const reconciled = reconcileLeaveCategoryBalance({
    categoryCode: 'CL',
    categoryName: 'Casual Leave',
    annualEntitlement: 8,
    entries: [restoredLedger],
  });
  assert.equal(reconciled.available, 2);

  const [downloaded] = await bucket.file(storagePath).download();
  const actualSha256 = crypto.createHash('sha256').update(downloaded).digest('hex');
  assert.equal(actualSha256, expectedSha256);

  // Newer DR_BETA record must remain untouched by selective restore
  const betaBal = (await db.doc('companies/DR_BETA/leave_balances/DR_B_EMP1').get()).data();
  assert.equal(betaBal.newerPostBackupMarker, true);
  assert.equal(betaBal.casualLeave.available, 5);

  // Verify Firestore security rules after restore (cross-tenant denied, client ledger write denied)
  const testEnv = await initializeTestEnvironment({
    projectId: process.env.FIREBASE_PROJECT_ID || 'attendancemsir',
    firestore: {
      host: '127.0.0.1',
      port: 38080,
      rules: fs.readFileSync('firestore.rules', 'utf8'),
    },
  });
  try {
    const empAlphaDb = testEnv
      .authenticatedContext('uid-dr-emp1', {
        companyId: 'DR_ALPHA',
        employeeId: 'DR_EMP1',
        role: 'employee',
        authVersion: 1,
      })
      .firestore();

    await assertSucceeds(getDoc(doc(empAlphaDb, 'companies/DR_ALPHA/leave_balances/DR_EMP1')));
    await assertFails(getDoc(doc(empAlphaDb, 'companies/DR_BETA/leave_balances/DR_B_EMP1')));
    await assertFails(
      setDoc(doc(empAlphaDb, 'companies/DR_ALPHA/leave_ledger/FORGED'), {
        companyId: 'DR_ALPHA',
        employeeId: 'DR_EMP1',
        daysDelta: 10,
      })
    );
  } finally {
    await testEnv.cleanup();
  }
});
