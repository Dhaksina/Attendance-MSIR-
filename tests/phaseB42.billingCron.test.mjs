import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { assertFails, assertSucceeds, initializeTestEnvironment } from '@firebase/rules-unit-testing';

const require = createRequire(import.meta.url);
const jiti = require('jiti')(import.meta.url);
const unwrap = (m) => (m && typeof m === 'object' && 'default' in m ? m.default : m);

const cronAuth = jiti('../api/_lib/cronAuth.ts');
const saasHandler = unwrap(jiti('../api/saas/index.ts'));
const punchHandler = unwrap(jiti('../api/attendance/punch.ts'));
const billingAuto = jiti('../api/saas/_billingAutomation.ts');

const hasEmulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST);

function parseHostPort(raw, defaultHost, defaultPort) {
  if (!raw) return { host: defaultHost, port: defaultPort };
  const [host, port] = raw.split(':');
  return { host: host || defaultHost, port: Number(port || defaultPort) };
}

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    status(c) {
      this.statusCode = c;
      return this;
    },
    setHeader(k, v) {
      this.headers[k] = v;
      return this;
    },
    json(p) {
      this.body = p;
      return this;
    },
    send(p) {
      this.body = typeof p === 'string' ? JSON.parse(p) : p;
      return this;
    },
    end() {
      return this;
    },
  };
}

async function callApi(handler, { method = 'POST', url = '', query = {}, body = {}, token = null, authHeader = null } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (authHeader !== null) headers.authorization = authHeader;
  else if (token) headers.authorization = `Bearer ${token}`;

  const req = {
    method,
    url,
    query,
    body,
    headers,
    socket: { remoteAddress: '127.0.0.1' },
  };
  const res = makeRes();
  await handler(req, res);
  return { statusCode: res.statusCode, body: res.body };
}

function listVercelApiEntrypoints(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith('_')) continue;
      results.push(...listVercelApiEntrypoints(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.startsWith('_')) {
      results.push(full);
    }
  }
  return results;
}

test('B4.2 Security Config: vercel.json headers, cron schedules, rewrites, .env.example, and 12/12 API count', () => {
  const entrypoints = listVercelApiEntrypoints(path.resolve('api'));
  assert.equal(entrypoints.length, 12, `Expected 12 Vercel API entrypoints, got ${entrypoints.length}`);

  const vercel = JSON.parse(fs.readFileSync(path.resolve('vercel.json'), 'utf8'));
  const billingRewrite = vercel.rewrites.find((r) => r.source === '/api/saas/process-billing');
  assert.equal(billingRewrite?.destination, '/api/saas/index?op=process-billing');

  const billingCron = vercel.crons.find((c) => c.path === '/api/saas/process-billing');
  const absenceCron = vercel.crons.find((c) => c.path === '/api/attendance/process-absences');
  assert.equal(billingCron?.schedule, '30 18 * * *'); // 00:00 IST
  assert.equal(absenceCron?.schedule, '0 19 * * *'); // 00:30 IST
  assert.equal(billingCron.path.includes('SECRET'), false);

  const globalHeaders = vercel.headers?.find((h) => h.source === '/(.*)')?.headers || [];
  const headerMap = Object.fromEntries(globalHeaders.map((h) => [h.key.toLowerCase(), h.value]));
  assert.ok(headerMap['strict-transport-security']?.includes('max-age='));
  assert.equal(headerMap['x-content-type-options'], 'nosniff');
  assert.equal(headerMap['x-frame-options'], 'DENY');
  assert.equal(headerMap['referrer-policy'], 'strict-origin-when-cross-origin');
  assert.ok(headerMap['permissions-policy']?.includes('geolocation=(self)'));
  const csp = headerMap['content-security-policy'] || headerMap['content-security-policy-report-only'] || '';
  assert.ok(csp.includes("frame-ancestors 'none'"));
  assert.equal(csp.includes('unsafe-eval'), false);
  assert.equal(csp.includes(' * '), false);

  const envExample = fs.readFileSync(path.resolve('.env.example'), 'utf8');
  assert.equal(envExample.includes('VITE_SUPABASE_URL'), false);
  assert.equal(envExample.includes('VITE_SUPABASE_ANON_KEY'), false);
  assert.ok(envExample.includes('CRON_SECRET'));
  assert.ok(envExample.includes('TRUSTED_PROXY_IPS'));
  assert.ok(envExample.includes('FIREBASE_SERVICE_ACCOUNT_JSON'));
});

test('B4.2 Cron Auth: constant-time helper rejects missing, empty, malformed, and wrong secrets', () => {
  const prev = process.env.CRON_SECRET;
  try {
    delete process.env.CRON_SECRET;
    assert.deepEqual(cronAuth.verifyCronAuthorization({ headers: { authorization: 'Bearer abc' } }), {
      authorized: false,
      reason: 'missing_secret_config',
    });

    process.env.CRON_SECRET = 'super-strong-cron-secret-b42';
    assert.deepEqual(cronAuth.verifyCronAuthorization({ headers: {} }), {
      authorized: false,
      reason: 'missing_header',
    });
    assert.deepEqual(cronAuth.verifyCronAuthorization({ headers: { authorization: 'Basic abc' } }), {
      authorized: false,
      reason: 'malformed_header',
    });
    assert.deepEqual(cronAuth.verifyCronAuthorization({ headers: { authorization: 'Bearer   ' } }), {
      authorized: false,
      reason: 'malformed_header',
    });
    assert.deepEqual(cronAuth.verifyCronAuthorization({ headers: { authorization: 'Bearer wrong-len' } }), {
      authorized: false,
      reason: 'invalid_secret',
    });
    assert.deepEqual(cronAuth.verifyCronAuthorization({ headers: { authorization: 'Bearer super-strong-cron-secret-b42' } }), {
      authorized: true,
      reason: 'ok',
    });
  } finally {
    if (prev === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prev;
  }
});

test('B4.2 Emulator: Cron routing, locking, continuation, absence checkpoint, and Firestore catch-all rules', { skip: !hasEmulator }, async () => {
  const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'attendancemsir';
  const { host: fsHost, port: fsPort } = parseHostPort(process.env.FIRESTORE_EMULATOR_HOST, '127.0.0.1', 8080);

  const testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      host: fsHost,
      port: fsPort,
      rules: fs.readFileSync(path.resolve('firestore.rules'), 'utf8'),
    },
  });

  const { getAdminAuth, getAdminDb } = jiti('../api/_lib/firebaseAdmin.ts');
  const db = getAdminDb();
  const auth = getAdminAuth();
  const prevCronSecret = process.env.CRON_SECRET;

  try {
    // 1. Billing Cron Routing & Auth via /api/saas/process-billing
    const saUid = (await auth.createUser({ email: `sa_b42_${Date.now()}@auth.atenhr.invalid`, password: 'StrongPassword#1' })).uid;
    await auth.setCustomUserClaims(saUid, { role: 'super_admin', superAdminId: 'SA_B42', authVersion: 1 });
    await db.doc('sys_super_admins/SA_B42').set({ id: 'SA_B42', authUid: saUid, status: 'Active', role: 'super_admin' });

    delete process.env.CRON_SECRET;
    const noConfigRes = await callApi(saasHandler, {
      method: 'POST',
      url: '/api/saas/process-billing',
      query: { op: 'process-billing' },
      token: 'anything',
    });
    assert.equal(noConfigRes.statusCode, 401);

    process.env.CRON_SECRET = 'b42-cron-secret-value';

    const missingHeaderRes = await callApi(saasHandler, {
      method: 'POST',
      url: '/api/saas/process-billing',
      query: { op: 'process-billing' },
    });
    assert.equal(missingHeaderRes.statusCode, 401);

    const wrongSecretRes = await callApi(saasHandler, {
      method: 'POST',
      url: '/api/saas/process-billing',
      query: { op: 'process-billing' },
      token: 'wrong-secret',
    });
    assert.equal(wrongSecretRes.statusCode, 401);

    const badMethodRes = await callApi(saasHandler, {
      method: 'DELETE',
      url: '/api/saas/process-billing',
      query: { op: 'process-billing' },
      token: 'b42-cron-secret-value',
    });
    assert.equal(badMethodRes.statusCode, 405);

    const publicRes = await callApi(saasHandler, {
      method: 'GET',
      url: '/api/saas/process-billing',
      query: { op: 'process-billing' },
    });
    assert.equal(publicRes.statusCode, 401);

    // Non-cron Super Admin request cannot bypass via /api/saas/process-billing without CRON_SECRET
    const saBypassRes = await callApi(saasHandler, {
      method: 'POST',
      url: '/api/saas/process-billing',
      query: { op: 'process-billing' },
      token: 'not-a-cron-secret',
    });
    assert.equal(saBypassRes.statusCode, 401);

    // Valid secret via /api/saas/process-billing executes cleanly
    await db.doc(billingAuto.BILLING_LOCK_DOC_PATH).delete().catch(() => {});
    await db.doc(billingAuto.BILLING_STATE_DOC_PATH).delete().catch(() => {});
    const validCronRes = await callApi(saasHandler, {
      method: 'GET',
      url: '/api/saas/process-billing',
      query: { op: 'process-billing' },
      token: 'b42-cron-secret-value',
    });
    assert.equal(validCronRes.statusCode, 200);
    assert.equal(validCronRes.body.success, true);

    // 2. Distributed Lock: acquire, concurrent reject, owner-only release, stale recovery
    await db.doc(billingAuto.BILLING_LOCK_DOC_PATH).delete().catch(() => {});
    const realNow = Date.now();
    const lock1 = await billingAuto.acquireBillingLock(db, 'run_A', 'BILLING_CRON', realNow, 60_000);
    assert.equal(lock1.acquired, true);

    const lockConcurrent = await billingAuto.acquireBillingLock(db, 'run_B', 'BILLING_CRON', realNow + 10_000, 60_000);
    assert.equal(lockConcurrent.acquired, false);
    assert.equal(lockConcurrent.existingOwnerRunId, 'run_A');

    // Concurrent HTTP cron invocation returns 409 already_running
    const httpConcurrent = await callApi(saasHandler, {
      method: 'POST',
      url: '/api/saas/process-billing',
      query: { op: 'process-billing' },
      token: 'b42-cron-secret-value',
    });
    assert.equal(httpConcurrent.statusCode, 409);
    assert.equal(httpConcurrent.body.status, 'already_running');

    // Non-owner cannot release lock
    assert.equal(await billingAuto.releaseBillingLock(db, 'run_B', 'completed', realNow + 20_000), false);
    // Owner releases lock
    assert.equal(await billingAuto.releaseBillingLock(db, 'run_A', 'completed', realNow + 20_000), true);

    // Stale lock recovery after expiry
    await billingAuto.acquireBillingLock(db, 'crashed_run', 'BILLING_CRON', 1_000_000, 5_000);
    const recoveredLock = await billingAuto.acquireBillingLock(db, 'recovery_run', 'BILLING_CRON', 1_010_000, 60_000);
    assert.equal(recoveredLock.acquired, true);
    assert.equal(await billingAuto.releaseBillingLock(db, 'crashed_run', 'completed', 1_011_000), false);
    assert.equal(await billingAuto.releaseBillingLock(db, 'recovery_run', 'completed', 1_011_000), true);

    // 3. Billing Continuation, Time Guard, Crash Recovery & Idempotency
    await db.doc('companies/PLATFORM/billing_config/supplier').set({
      legalBusinessName: 'AtomSI Technologies Pvt Ltd',
      brandName: 'AtomSI',
      gstin: '33AAACA1234A1Z5',
      pan: 'AAACA1234A',
      state: 'Tamil Nadu',
      stateCode: '33',
      registeredAddress: '100 Tech Park, Chennai 600096',
      email: 'billing@atomsi.in',
      phone: '+91-44-40000000',
      gstEnabled: true,
      gstRatePercent: 18,
      invoicePrefix: 'ATSI',
    });

    const suffix = Date.now();
    const c1 = `B42_C1_${suffix}`;
    const c2 = `B42_C2_${suffix}`;
    const targetIstDate = '2027-03-25';
    const nextRenewal = '2027-03-30'; // within 7 days -> should issue 1 renewal invoice per company
    for (const cid of [c1, c2]) {
      await db.doc(`companies/${cid}`).set({
        companyId: cid,
        companyName: `Co ${cid}`,
        status: 'Active',
        billingDetails: {
          legalName: `Legal ${cid}`,
          billingContactName: 'Finance',
          billingContactEmail: `fin@${cid.toLowerCase()}.invalid`,
          billingPhone: '9876543210',
          address: '100 Main Rd, Bengaluru',
          state: 'Karnataka',
          stateCode: '29',
          gstin: '',
        },
        subscription: {
          status: 'Active',
          planTier: 'startup',
          edition: 'standard',
          billingCycle: 'monthly',
          contractedMonthlyPricePaise: 100000,
          billingAnchorDay: 30,
          nextRenewalDate: nextRenewal,
        },
      });
    }

    await db.doc(billingAuto.BILLING_LOCK_DOC_PATH).delete().catch(() => {});
    await db.doc(billingAuto.BILLING_STATE_DOC_PATH).delete().catch(() => {});

    // Time guard (maxExecutionMs: 0) pauses immediately before processing
    const timedOutRun = await billingAuto.runBillingAutomationCore({
      db,
      asOfIstDate: targetIstDate,
      actorId: 'BILLING_CRON',
      maxExecutionMs: 0,
    });
    assert.equal(timedOutRun.status, 'paused_for_continuation');
    assert.equal(timedOutRun.paused, true);

    // Next run resumes from durable checkpoint, processes 1 company, pauses
    const part1 = await billingAuto.runBillingAutomationCore({
      db,
      asOfIstDate: targetIstDate,
      actorId: 'BILLING_CRON',
      maxCompaniesPerRun: 1,
    });
    assert.equal(part1.resumedFromCheckpoint, true);
    assert.equal(part1.paused, true);

    // Simulated crash leaves lock; then expired lease + resume completes remaining work without duplicate invoices
    await assert.rejects(
      () =>
        billingAuto.runBillingAutomationCore({
          db,
          asOfIstDate: targetIstDate,
          actorId: 'BILLING_CRON',
          leaseMs: 1_000,
          simulateCrash: true,
        }),
      /Simulated billing automation crash/
    );
    // Force lock expiry for immediate recovery test
    await db.doc(billingAuto.BILLING_LOCK_DOC_PATH).update({ expiresAtMs: Date.now() - 1000 });

    const resumedFinal = await billingAuto.runBillingAutomationCore({
      db,
      asOfIstDate: targetIstDate,
      actorId: 'BILLING_CRON',
    });
    assert.equal(resumedFinal.status, 'completed', `Unexpected status: ${resumedFinal.status}, errors=${JSON.stringify(resumedFinal.errors)}`);
    assert.equal(resumedFinal.paused, false);

    // Re-running on same day must NOT create duplicate renewal invoices
    const retryRun = await billingAuto.runBillingAutomationCore({
      db,
      asOfIstDate: targetIstDate,
      actorId: 'BILLING_CRON',
    });
    assert.equal(retryRun.status, 'completed');
    assert.equal(retryRun.renewalInvoicesCreated, 0);

    for (const cid of [c1, c2]) {
      const invs = await db
        .collection('companies/PLATFORM/invoices')
        .where('renewalPeriodKey', '==', `${cid}__${nextRenewal}`)
        .get();
      assert.equal(invs.size, 1, `Expected exactly 1 renewal invoice for ${cid}`);
    }

    // 4. Absence Processing Cron Auth & Checkpoint Compatibility
    const badAbs = await callApi(punchHandler, {
      method: 'GET',
      url: '/api/attendance/process-absences',
      query: { op: 'process-absences' },
      token: 'wrong-secret',
    });
    assert.equal(badAbs.statusCode, 401);

    const okAbs = await callApi(punchHandler, {
      method: 'GET',
      url: '/api/attendance/process-absences',
      query: { op: 'process-absences', targetDate: '2026-12-10', companyId: c1 },
      token: 'b42-cron-secret-value',
    });
    assert.equal(okAbs.statusCode, 200);

    // 5. Firestore Rules: Catch-all deny + B4.1 notifications still functional
    const { doc, getDoc, setDoc } = await import('firebase/firestore');
    const empUid = `uid_emp_b42_${suffix}`;
    await db.doc(`companies/${c1}/employees/EMP1`).set({
      id: 'EMP1',
      companyId: c1,
      role: 'employee',
      status: 'Active',
      authUid: empUid,
    });
    await db.doc(`companies/${c1}/notifications/notif_b42_1`).set({
      id: 'notif_b42_1',
      recipientUid: empUid,
      companyId: c1,
      title: 'Test',
      read: false,
      createdAt: new Date().toISOString(),
    });

    const empCtx = testEnv.authenticatedContext(empUid, { companyId: c1, employeeId: 'EMP1', role: 'employee' }).firestore();
    const saCtx = testEnv.authenticatedContext(saUid, { role: 'super_admin', superAdminId: 'SA_B42' }).firestore();

    // Unmatched root / company subcollection denied by catch-all
    await assertFails(getDoc(doc(empCtx, 'unknown_root_collection/doc1')));
    await assertFails(setDoc(doc(empCtx, 'unknown_root_collection/doc1'), { a: 1 }));
    await assertFails(getDoc(doc(saCtx, `companies/${c1}/unknown_sub/doc1`)));
    await assertFails(getDoc(doc(empCtx, 'companies/PLATFORM/locks/billing_automation')));

    // B4.1 notification read still succeeds
    await assertSucceeds(getDoc(doc(empCtx, `companies/${c1}/notifications/notif_b42_1`)));
  } finally {
    if (prevCronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevCronSecret;
    await testEnv.cleanup();
  }
});
