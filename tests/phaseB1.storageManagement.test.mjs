import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { assertFails, initializeTestEnvironment } from '@firebase/rules-unit-testing';

const require = createRequire(import.meta.url);
const jiti = require('jiti')(import.meta.url);
const unwrapDefault = (m) => (m && typeof m === 'object' && 'default' in m ? m.default : m);

const hasEmulator = Boolean(
  process.env.FIRESTORE_EMULATOR_HOST &&
    process.env.FIREBASE_AUTH_EMULATOR_HOST &&
    process.env.FIREBASE_STORAGE_EMULATOR_HOST
);

const PNG_1X1_BUF = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k] = v; return this; },
    json(p) { this.body = p; return this; },
    send(p) { this.body = typeof p === 'string' ? JSON.parse(p) : p; return this; },
    end() { return this; },
  };
}

async function callApi(handler, { method = 'POST', url = '', query = {}, body = {}, token = null } = {}) {
  const req = {
    method,
    url,
    query,
    body,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      'x-forwarded-for': '127.0.0.1',
    },
  };
  const res = makeRes();
  await handler(req, res);
  return res;
}

test('Unit: Storage warning thresholds (80%, 90%, 100%) and path classification', async () => {
  const mod = jiti('../api/_lib/storageQuota.ts');
  const { computeStorageWarningLevel, classifyCompanyStoragePath } = mod;

  assert.deepEqual(computeStorageWarningLevel(500, null), { usagePercent: 0, warningLevel: 'none' });
  assert.equal(computeStorageWarningLevel(799, 1000).warningLevel, 'none');
  assert.equal(computeStorageWarningLevel(800, 1000).warningLevel, 'warning_80');
  assert.equal(computeStorageWarningLevel(900, 1000).warningLevel, 'warning_90');
  assert.equal(computeStorageWarningLevel(1000, 1000).warningLevel, 'blocked_100');

  assert.equal(classifyCompanyStoragePath('REVA', 'companies/REVA/claims/E1/C1/X1/r.png'), 'claims');
  assert.equal(classifyCompanyStoragePath('REVA', 'company-branding/REVA/logo-1.png'), 'branding');
  assert.equal(classifyCompanyStoragePath('REVA', 'companies/MSIR/claims/E1/C1/X1/r.png'), null);
  assert.equal(classifyCompanyStoragePath('REVA', 'companies/REVA/../MSIR/claims/r.png'), null);
});

test('Phase B1 Storage Management Integration (Quotas, Concurrency, Idempotency, Reconciliation, Requests, Rules)', { skip: !hasEmulator }, async (t) => {
  const adminMod = jiti('../api/_lib/firebaseAdmin.ts');
  const saasHandler = unwrapDefault(jiti('../api/saas/index.ts'));
  const accountHandler = unwrapDefault(jiti('../api/auth/account.ts'));

  const db = adminMod.getAdminDb();
  const auth = adminMod.getAdminAuth();
  const bucket = adminMod.getAdminStorageBucket();

  const [fsHost, fsPort] = process.env.FIRESTORE_EMULATOR_HOST.split(':');
  const [stHost, stPort] = process.env.FIREBASE_STORAGE_EMULATOR_HOST.replace(/^https?:\/\//, '').split(':');

  const testEnv = await initializeTestEnvironment({
    projectId: process.env.FIREBASE_PROJECT_ID || 'attendancemsir',
    firestore: { host: fsHost, port: Number(fsPort), rules: fs.readFileSync('firestore.rules', 'utf8') },
    storage: { host: stHost, port: Number(stPort), rules: fs.readFileSync('storage.rules', 'utf8') },
  });

  const signInEmailPwd = async (email, password) => {
    const r = await fetch(
      `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, returnSecureToken: true }),
      }
    );
    return (await r.json()).idToken;
  };

  // Provision Super Admin
  const saId = 'SA_STR_TEST';
  const saEmail = 'sa.sa_str_test@auth.atenhr.invalid';
  let saUid;
  try { saUid = (await auth.getUserByEmail(saEmail)).uid; } catch {
    saUid = (await auth.createUser({ email: saEmail, password: 'SaStrong#Password1' })).uid;
  }
  await auth.setCustomUserClaims(saUid, { role: 'super_admin', superAdminId: saId, authVersion: 1, mustChangePassword: false });
  await db.doc(`sys_super_admins/${saId}`).set({
    superAdminId: saId, role: 'super_admin', authUid: saUid, authVersion: 1, status: 'Active', mustChangePassword: false,
  });
  const saToken = await signInEmailPwd(saEmail, 'SaStrong#Password1');

  const suffix = Date.now().toString().slice(-5);
  const cid = `STR_${suffix}`;
  const adminEmail = `admin.${cid.toLowerCase()}@auth.atenhr.invalid`;
  let admUid;
  try { admUid = (await auth.getUserByEmail(adminEmail)).uid; } catch {
    admUid = (await auth.createUser({ email: adminEmail, password: 'AdmStrong#Password1' })).uid;
  }
  await auth.setCustomUserClaims(admUid, { companyId: cid, employeeId: 'ADMIN', role: 'admin', authVersion: 1 });
  await db.doc(`companies/${cid}`).set({
    companyId: cid, companyName: 'Storage Test Co', status: 'Active', packageType: 'HRMS + Claims', claimsEnabled: true, adminEmployeeId: 'ADMIN',
  });
  await db.doc(`companies/${cid}/employees/ADMIN`).set({
    companyId: cid, employeeId: 'ADMIN', authUid: admUid, role: 'admin', status: 'Active', authVersion: 1,
  });
  const admToken = await signInEmailPwd(adminEmail, 'AdmStrong#Password1');

  await t.test('1. Super Admin assigns quota, concurrent reservations cannot exceed 100%, commit is idempotent, abort releases bytes', async () => {
    const qRes = await callApi(saasHandler, {
      token: saToken,
      body: { action: 'set_company_storage_quota', companyId: cid, storageQuotaBytes: 1000 },
    });
    assert.equal(qRes.statusCode, 200);
    assert.equal(qRes.body.storageQuotaBytes, 1000);

    // Concurrent reservations of 600 bytes each when quota is 1000 bytes -> 1 succeeds, 1 blocked (403)
    const [r1, r2] = await Promise.all([
      callApi(accountHandler, {
        token: admToken,
        query: { op: 'storage-reserve' },
        body: { category: 'claims', storagePath: `companies/${cid}/claims/ADMIN/C1/E1/f1.png`, fileSizeBytes: 600 },
      }),
      callApi(accountHandler, {
        token: admToken,
        query: { op: 'storage-reserve' },
        body: { category: 'claims', storagePath: `companies/${cid}/claims/ADMIN/C1/E1/f2.png`, fileSizeBytes: 600 },
      }),
    ]);
    const statuses = [r1.statusCode, r2.statusCode].sort();
    assert.deepEqual(statuses, [200, 403]);

    const winner = r1.statusCode === 200 ? r1 : r2;
    const winnerPath = r1.statusCode === 200
      ? `companies/${cid}/claims/ADMIN/C1/E1/f1.png`
      : `companies/${cid}/claims/ADMIN/C1/E1/f2.png`;

    // Upload actual file to Storage and commit twice (must be idempotent!)
    await bucket.file(winnerPath).save(PNG_1X1_BUF, { metadata: { contentType: 'image/png' } });
    const c1 = await callApi(accountHandler, {
      token: admToken,
      query: { op: 'storage-commit' },
      body: { reservationId: winner.body.reservationId, storagePath: winnerPath },
    });
    assert.equal(c1.statusCode, 200);
    assert.equal(c1.body.alreadyCommitted, false);
    assert.equal(c1.body.actualBytes, PNG_1X1_BUF.length);

    const c2 = await callApi(accountHandler, {
      token: admToken,
      query: { op: 'storage-commit' },
      body: { reservationId: winner.body.reservationId, storagePath: winnerPath },
    });
    assert.equal(c2.statusCode, 200);
    assert.equal(c2.body.alreadyCommitted, true);
    assert.equal(c2.body.usedBytes, PNG_1X1_BUF.length);

    // Reserve and abort -> releases reserved bytes
    const rAbort = await callApi(accountHandler, {
      token: admToken,
      query: { op: 'storage-reserve' },
      body: { category: 'avatars', storagePath: `companies/${cid}/avatars/ADMIN/a1.png`, fileSizeBytes: 500 },
    });
    assert.equal(rAbort.statusCode, 200);
    const ab = await callApi(accountHandler, {
      token: admToken,
      query: { op: 'storage-abort' },
      body: { reservationId: rAbort.body.reservationId },
    });
    assert.equal(ab.statusCode, 200);
    const compAfter = (await db.doc(`companies/${cid}`).get()).data();
    assert.equal(compAfter.storageReservedBytes, 0);
  });

  await t.test('2. Cross-tenant storage reservation & direct Storage upload at 100% quota are blocked', async () => {
    const crossRes = await callApi(accountHandler, {
      token: admToken,
      query: { op: 'storage-reserve' },
      body: { category: 'claims', storagePath: `companies/MSIR/claims/ADMIN/C1/E1/evil.png`, fileSizeBytes: 100 },
    });
    assert.equal(crossRes.statusCode, 403);

    // Set quota equal to current usedBytes (100% full) -> storage.rules blocks direct SDK upload
    const curUsed = Number((await db.doc(`companies/${cid}`).get()).data().storageUsedBytes || 0);
    await callApi(saasHandler, {
      token: saToken,
      body: { action: 'set_company_storage_quota', companyId: cid, storageQuotaBytes: curUsed },
    });
    const bucketUrl = `gs://${bucket.name}`;
    const admCtx = testEnv.authenticatedContext(admUid, {
      companyId: cid, employeeId: 'ADMIN', role: 'admin', authVersion: 1,
    });
    await assertFails(
      admCtx.storage(bucketUrl).ref(`companies/${cid}/claims/ADMIN/C1/E1/direct_over.png`).put(new Uint8Array([1, 2, 3]), { contentType: 'image/png' })
    );
  });

  await t.test('3. Reconciliation computes exact bytes for existing Storage files', async () => {
    await bucket.file(`companies/${cid}/leaves/ADMIN/L1/doc.pdf`).save(Buffer.alloc(321, 1), {
      metadata: { contentType: 'application/pdf' },
    });
    const rec = await callApi(saasHandler, {
      token: saToken,
      body: { action: 'reconcile_company_storage', companyId: cid },
    });
    assert.equal(rec.statusCode, 200);
    assert.equal(rec.body.results[0].storageUsedBytes, PNG_1X1_BUF.length + 321);
    assert.equal(rec.body.results[0].storageCategoryBytes.claims, PNG_1X1_BUF.length);
    assert.equal(rec.body.results[0].storageCategoryBytes.leaves, 321);
    assert.equal(rec.body.results[0].storageFileCount, 2);
  });

  await t.test('4. Storage increase request workflow (Admin requests -> Super Admin approves & updates quota)', async () => {
    const reqRes = await callApi(accountHandler, {
      token: admToken,
      query: { op: 'storage-request' },
      body: { requestedQuotaBytes: 5000000, reason: 'Need more space for monthly receipts' },
    });
    assert.equal(reqRes.statusCode, 201);
    const requestId = reqRes.body.request.requestId;

    // Duplicate pending request blocked
    const dupRes = await callApi(accountHandler, {
      token: admToken,
      query: { op: 'storage-request' },
      body: { requestedQuotaBytes: 6000000, reason: 'Duplicate request test' },
    });
    assert.equal(dupRes.statusCode, 409);

    // Super Admin approves
    const approveRes = await callApi(saasHandler, {
      token: saToken,
      body: { action: 'resolve_storage_request', requestId, decision: 'approve' },
    });
    assert.equal(approveRes.statusCode, 200);
    assert.equal(approveRes.body.request.status, 'Approved');
    const compAfter = (await db.doc(`companies/${cid}`).get()).data();
    assert.equal(compAfter.storageQuotaBytes, 5000000);
  });

  await t.test('5. Late commit after expiration is rejected (410), and delete releases bytes exactly once even at 100% quota', async () => {
    const expPath = `companies/${cid}/claims/ADMIN/C1/E2/expired.png`;
    const resExp = await callApi(accountHandler, {
      token: admToken,
      query: { op: 'storage-reserve' },
      body: { category: 'claims', storagePath: expPath, fileSizeBytes: 100 },
    });
    assert.equal(resExp.statusCode, 200);
    // Force expiration on reservation doc
    await db.doc(`companies/${cid}/storage_reservations/${resExp.body.reservationId}`).update({
      expiresAtMs: Date.now() - 1000,
    });
    await bucket.file(expPath).save(PNG_1X1_BUF, { metadata: { contentType: 'image/png' } });

    const lateCommit = await callApi(accountHandler, {
      token: admToken,
      query: { op: 'storage-commit' },
      body: { reservationId: resExp.body.reservationId, storagePath: expPath },
    });
    assert.equal(lateCommit.statusCode, 410);
    const [expStillExists] = await bucket.file(expPath).exists();
    assert.equal(expStillExists, false);
    const compAfterExp = (await db.doc(`companies/${cid}`).get()).data();
    assert.equal(compAfterExp.storageReservedBytes, 0);

    // Reduce quota below current usage -> overQuota=true, new upload blocked, deletion still works & is idempotent
    const beforeDel = (await db.doc(`companies/${cid}`).get()).data();
    const curUsed = Number(beforeDel.storageUsedBytes || 0);
    const reduceRes = await callApi(saasHandler, {
      token: saToken,
      body: { action: 'set_company_storage_quota', companyId: cid, storageQuotaBytes: Math.max(1, curUsed - 10) },
    });
    assert.equal(reduceRes.statusCode, 200);
    assert.equal(reduceRes.body.overQuota, true);
    assert.equal(reduceRes.body.warningLevel, 'blocked_100');

    const delTarget = `companies/${cid}/leaves/ADMIN/L1/doc.pdf`;
    const del1 = await callApi(accountHandler, {
      token: admToken,
      query: { op: 'storage-delete' },
      body: { storagePath: delTarget },
    });
    assert.equal(del1.statusCode, 200);
    assert.equal(del1.body.deleted, true);
    assert.equal(del1.body.releasedBytes, 321);

    // Repeat delete must NOT double-decrement
    const del2 = await callApi(accountHandler, {
      token: admToken,
      query: { op: 'storage-delete' },
      body: { storagePath: delTarget },
    });
    assert.equal(del2.statusCode, 200);
    assert.equal(del2.body.deleted, false);
    assert.equal(del2.body.releasedBytes, 0);
  });

  await t.test('6. Reconciliation covers MSIR & REVA cleanly, reports missing/untracked metadata, and enforces role boundaries', async () => {
    // Seed MSIR & REVA companies and known files
    await db.doc('companies/MSIR').set({ companyId: 'MSIR', companyName: 'MSIR', status: 'Active' }, { merge: true });
    await db.doc('companies/REVA').set({ companyId: 'REVA', companyName: 'Reva', status: 'Active' }, { merge: true });
    await bucket.file('companies/MSIR/claims/E1/C1/X1/msir_rec.png').save(Buffer.alloc(200, 2));
    await bucket.file('companies/MSIR/misc/custom.bin').save(Buffer.alloc(50, 3));
    await bucket.file('companies/REVA/avatars/E2/reva_av.png').save(Buffer.alloc(150, 4));
    await db.doc('companies/MSIR/storage_objects/fake_missing_doc').set({
      storagePath: 'companies/MSIR/claims/E1/C1/X1/missing.png',
      sizeBytes: 999,
    });

    const recAll = await callApi(saasHandler, {
      token: saToken,
      body: { action: 'reconcile_company_storage' },
    });
    assert.equal(recAll.statusCode, 200);
    const msirRec = recAll.body.results.find((r) => r.companyId === 'MSIR');
    const revaRec = recAll.body.results.find((r) => r.companyId === 'REVA');
    assert.equal(msirRec.storageUsedBytes >= 250, true);
    assert.equal(msirRec.storageCategoryBytes.other >= 50, true);
    assert.equal(msirRec.missingObjects.includes('companies/MSIR/claims/E1/C1/X1/missing.png'), true);
    assert.equal(msirRec.untrackedObjects.includes('companies/MSIR/claims/E1/C1/X1/msir_rec.png'), true);
    assert.equal(revaRec.storageUsedBytes >= 150, true);

    // Repeat reconciliation does not double-count
    const recRepeat = await callApi(saasHandler, {
      token: saToken,
      body: { action: 'reconcile_company_storage', companyId: 'MSIR' },
    });
    assert.equal(recRepeat.body.results[0].storageUsedBytes, msirRec.storageUsedBytes);

    // Role boundaries: Company Admin cannot call /api/saas or reconcile another company; Manager/Employee cannot request or reconcile
    const saasBlocked = await callApi(saasHandler, {
      token: admToken,
      body: { action: 'set_company_storage_quota', companyId: cid, storageQuotaBytes: 999999 },
    });
    assert.equal(saasBlocked.statusCode, 403);

    const crossRecBlocked = await callApi(accountHandler, {
      token: admToken,
      query: { op: 'storage-reconcile' },
      body: { companyId: 'MSIR' },
    });
    assert.equal(crossRecBlocked.statusCode, 403);

    const empEmail = `emp.${cid.toLowerCase()}@auth.atenhr.invalid`;
    let empUid;
    try { empUid = (await auth.getUserByEmail(empEmail)).uid; } catch {
      empUid = (await auth.createUser({ email: empEmail, password: 'EmpStrong#Password1' })).uid;
    }
    await auth.setCustomUserClaims(empUid, { companyId: cid, employeeId: 'E1', role: 'employee', authVersion: 1 });
    await db.doc(`companies/${cid}/employees/E1`).set({
      companyId: cid, employeeId: 'E1', authUid: empUid, role: 'employee', status: 'Active', authVersion: 1,
    });
    const empToken = await signInEmailPwd(empEmail, 'EmpStrong#Password1');

    const empReqBlocked = await callApi(accountHandler, {
      token: empToken,
      query: { op: 'storage-request' },
      body: { requestedQuotaBytes: 9999999, reason: 'Unauthorized employee request' },
    });
    assert.equal(empReqBlocked.statusCode, 403);

    const empRecBlocked = await callApi(accountHandler, {
      token: empToken,
      query: { op: 'storage-reconcile' },
      body: {},
    });
    assert.equal(empRecBlocked.statusCode, 403);

    const empDelOtherBlocked = await callApi(accountHandler, {
      token: empToken,
      query: { op: 'storage-delete' },
      body: { storagePath: `companies/${cid}/claims/ADMIN/C1/E1/f1.png` },
    });
    assert.equal(empDelOtherBlocked.statusCode, 403);
  });

  await testEnv.cleanup();
});
