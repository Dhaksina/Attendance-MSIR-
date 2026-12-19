import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { assertFails, assertSucceeds, initializeTestEnvironment } from '@firebase/rules-unit-testing';

const require = createRequire(import.meta.url);
const jiti = require('jiti')(import.meta.url);

const notifService = jiti('../api/_lib/notificationService.ts');
const notifNav = jiti('../src/utils/notificationNavigation.ts');

const hasEmulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST);

function parseHostPort(raw, defaultHost, defaultPort) {
  if (!raw) return { host: defaultHost, port: defaultPort };
  const [host, port] = raw.split(':');
  return { host: host || defaultHost, port: Number(port || defaultPort) };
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

test('B4.1 Architecture: only in_app adapter is registered and Vercel function count stays 12/12', () => {
  assert.deepEqual(notifService.getRegisteredNotificationChannels(), ['in_app']);
  const entrypoints = listVercelApiEntrypoints(path.resolve('api'));
  assert.equal(entrypoints.length, 12, `Expected 12 Vercel API entrypoints, got ${entrypoints.length}: ${entrypoints.join(', ')}`);

  // Verify billingEmailQueue worker is never invoked inside api/
  const allApiFiles = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (e.isFile() && e.name.endsWith('.ts')) allApiFiles.push(f);
    }
  };
  walk(path.resolve('api'));
  for (const file of allApiFiles) {
    if (file.endsWith('billingEmailQueue.ts')) continue;
    const src = fs.readFileSync(file, 'utf8');
    assert.equal(src.includes('processBillingEmailQueue'), false, `${file} must not invoke processBillingEmailQueue`);
  }
});

test('B4.1 Helpers: deterministic IDs, deduplication, and internal actionUrl sanitization', () => {
  const id1 = notifService.makeNotificationId('leave:123', 'uid_a');
  const id2 = notifService.makeNotificationId('leave:123', 'uid_a');
  const id3 = notifService.makeNotificationId('leave:123', 'uid_b');
  assert.equal(id1, id2);
  assert.notEqual(id1, id3);
  assert.ok(id1.startsWith('notif_'));

  const deduped = notifService.dedupeRecipients(
    [
      { uid: 'u1', role: 'admin', companyId: 'C1' },
      { uid: 'u1', role: 'admin', companyId: 'C1' },
      { uid: 'u2', role: 'manager', companyId: 'C1' },
      { uid: '', role: 'employee', companyId: 'C1' },
    ],
    'u2'
  );
  assert.deepEqual(deduped.map((r) => r.uid), ['u1']);

  // Sanitization
  assert.equal(notifService.sanitizeInternalActionUrl('/admin-approvals'), '/admin-approvals');
  assert.equal(notifService.sanitizeInternalActionUrl('settings?tab=billing'), '/settings?tab=billing');
  assert.equal(notifService.sanitizeInternalActionUrl('/settings?tab=billing&evil=1'), '/settings?tab=billing');
  assert.equal(notifService.sanitizeInternalActionUrl('https://evil.example/phish'), null);
  assert.equal(notifService.sanitizeInternalActionUrl('//evil.example/phish'), null);
  assert.equal(notifService.sanitizeInternalActionUrl('javascript:alert(1)'), null);
  assert.equal(notifService.sanitizeInternalActionUrl('/unknown-route'), null);
  assert.equal(notifService.sanitizeInternalActionUrl(null), null);
});

test('B4.1 Navigation: role-based actionUrl parsing and relative time formatting', () => {
  assert.deepEqual(notifNav.parseNotificationActionUrl('/leave', 'employee'), { page: 'leave' });
  assert.equal(notifNav.parseNotificationActionUrl('/admin-approvals', 'employee'), null);
  assert.equal(notifNav.parseNotificationActionUrl('/super-admin-dashboard?tab=billing', 'admin'), null);
  assert.deepEqual(notifNav.parseNotificationActionUrl('/super-admin-dashboard?tab=billing', 'super_admin'), {
    page: 'super-admin-dashboard',
    tab: 'billing',
  });
  assert.equal(notifNav.parseNotificationActionUrl('/admin-approvals', 'super_admin'), null);
  assert.deepEqual(notifNav.parseNotificationActionUrl('/manager-claims', 'manager'), { page: 'manager-claims' });
  assert.deepEqual(notifNav.parseNotificationActionUrl('/settings?tab=storage', 'admin'), {
    page: 'settings',
    tab: 'storage',
  });
  assert.equal(notifNav.parseNotificationActionUrl('https://attacker.com', 'admin'), null);

  const now = Date.parse('2026-12-18T10:00:00.000Z');
  assert.equal(notifNav.formatRelativeNotificationTime('2026-12-18T09:59:40.000Z', now), 'Just now');
  assert.equal(notifNav.formatRelativeNotificationTime('2026-12-18T09:45:00.000Z', now), '15m ago');
  assert.equal(notifNav.formatRelativeNotificationTime('2026-12-18T07:00:00.000Z', now), '3h ago');
  assert.equal(notifNav.formatRelativeNotificationTime('2026-12-17T07:00:00.000Z', now), 'Yesterday');
  assert.equal(notifNav.formatRelativeNotificationTime('2026-12-15T07:00:00.000Z', now), '3d ago');
});

test('B4.1 Reliability: failed notification adapter is isolated and never throws', async () => {
  const failingAdapter = {
    channel: 'mock_fail',
    async deliver() {
      throw new Error('simulated adapter crash');
    },
  };
  let deliveredCount = 0;
  const okAdapter = {
    channel: 'mock_ok',
    async deliver(_event, recipients) {
      deliveredCount = recipients.length;
      return {
        channel: 'mock_ok',
        attempted: recipients.length,
        delivered: recipients.length,
        skippedDuplicate: 0,
        failed: 0,
        errors: [],
      };
    },
  };
  const dispatcher = new notifService.NotificationDispatcher([failingAdapter, okAdapter]);
  assert.deepEqual(dispatcher.getChannels(), ['mock_fail', 'mock_ok']);

  const results = await notifService.dispatchNotificationSafely(
    {
      eventType: 'TEST_EVENT',
      companyId: 'COMP_TEST',
      category: 'system',
      title: 'Test',
      message: 'Body',
      idempotencyKey: 'test:1',
    },
    [{ uid: 'uid_1', role: 'employee', companyId: 'COMP_TEST' }],
    { dispatcher }
  );

  assert.equal(results.length, 2);
  assert.equal(results[0].failed, 1);
  assert.equal(results[1].delivered, 1);
  assert.equal(deliveredCount, 1);
});

test('B4.1 Emulator: end-to-end persistence, recipient resolution, dedup, and all 9 Firestore rules', { skip: !hasEmulator }, async () => {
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

  const { getAdminDb } = jiti('../api/_lib/firebaseAdmin.ts');
  const db = getAdminDb();

  const suffix = `B41_${Date.now()}`;
  const compA = `COMP_A_${suffix}`;
  const compB = `COMP_B_${suffix}`;
  const sa1Id = `SA1_${suffix}`;
  const sa2Id = `SA2_${suffix}`;

  const uidEmpA = `uid_emp_a_${suffix}`;
  const uidEmpA2 = `uid_emp_a2_${suffix}`;
  const uidMgrA = `uid_mgr_a_${suffix}`;
  const uidAdmA = `uid_adm_a_${suffix}`;
  const uidInactiveA = `uid_inact_a_${suffix}`;
  const uidAdmB = `uid_adm_b_${suffix}`;
  const uidSa1 = `uid_sa1_${suffix}`;
  const uidSa2 = `uid_sa2_${suffix}`;

  try {
    // Seed companies, employees, and super admins
    await db.doc(`companies/${compA}`).set({ companyId: compA, companyName: 'Alpha Co', status: 'Active' });
    await db.doc(`companies/${compB}`).set({ companyId: compB, companyName: 'Beta Co', status: 'Active' });

    await db.doc(`companies/${compA}/employees/ADM1`).set({ id: 'ADM1', companyId: compA, role: 'admin', status: 'Active', authUid: uidAdmA, fullName: 'Alpha Admin' });
    await db.doc(`companies/${compA}/employees/MGR1`).set({ id: 'MGR1', companyId: compA, role: 'manager', status: 'Active', authUid: uidMgrA, fullName: 'Alpha Manager' });
    await db.doc(`companies/${compA}/employees/EMP1`).set({ id: 'EMP1', companyId: compA, role: 'employee', status: 'Active', authUid: uidEmpA, managerEmployeeId: 'MGR1', fullName: 'Alpha Emp 1' });
    await db.doc(`companies/${compA}/employees/EMP2`).set({ id: 'EMP2', companyId: compA, role: 'employee', status: 'Active', authUid: uidEmpA2, fullName: 'Alpha Emp 2 (no mgr)' });
    await db.doc(`companies/${compA}/employees/INACT1`).set({ id: 'INACT1', companyId: compA, role: 'admin', status: 'Inactive', authUid: uidInactiveA, fullName: 'Inactive Admin' });

    await db.doc(`companies/${compB}/employees/ADMB`).set({ id: 'ADMB', companyId: compB, role: 'admin', status: 'Active', authUid: uidAdmB, fullName: 'Beta Admin' });

    await db.doc(`sys_super_admins/${sa1Id}`).set({ id: sa1Id, status: 'Active', authUid: uidSa1, name: 'SA One' });
    await db.doc(`sys_super_admins/${sa2Id}`).set({ id: sa2Id, status: 'Active', authUid: uidSa2, name: 'SA Two' });

    // 1. Recipient resolution (including inactive exclusion & admin fallback)
    const emp1Rec = await notifService.resolveEmployeeRecipient(db, compA, 'EMP1');
    assert.equal(emp1Rec?.uid, uidEmpA);
    assert.equal(await notifService.resolveEmployeeRecipient(db, compA, 'INACT1'), null);

    const mgrApprovers = await notifService.resolveApproverRecipients(db, compA, 'EMP1');
    assert.deepEqual(mgrApprovers.map((r) => r.uid), [uidMgrA]);

    const fallbackApprovers = await notifService.resolveApproverRecipients(db, compA, 'EMP2');
    assert.deepEqual(fallbackApprovers.map((r) => r.uid), [uidAdmA]);

    const adminsA = await notifService.resolveCompanyAdminRecipients(db, compA);
    assert.deepEqual(adminsA.map((r) => r.uid), [uidAdmA]);

    const superAdmins = await notifService.resolveSuperAdminRecipients(db);
    assert.ok(superAdmins.some((r) => r.uid === uidSa1));
    assert.ok(superAdmins.some((r) => r.uid === uidSa2));

    // 2. Notification creation for Manager approval, Employee decision, Claims, Billing, and Super Admin
    const mgrRes = await notifService.dispatchNotification(
      {
        eventType: 'LEAVE_REQUEST_SUBMITTED',
        companyId: compA,
        category: 'leave',
        title: 'New Leave Request',
        message: 'Alpha Emp 1 submitted a Casual Leave request.',
        entityType: 'leave_request',
        entityId: 'LR-1',
        actionUrl: '/manager-approvals',
        idempotencyKey: `leave_sub:${compA}:LR-1`,
      },
      mgrApprovers,
      { db }
    );
    assert.equal(mgrRes[0].delivered, 1);

    const empRes = await notifService.dispatchNotification(
      {
        eventType: 'LEAVE_APPROVED',
        companyId: compA,
        category: 'leave',
        title: 'Leave Request Approved',
        message: 'Your leave request (LR-1) was approved.',
        entityType: 'leave_request',
        entityId: 'LR-1',
        actionUrl: '/leave',
        idempotencyKey: `leave_dec:${compA}:LR-1:Approved`,
      },
      [emp1Rec],
      { db }
    );
    assert.equal(empRes[0].delivered, 1);

    const claimRes = await notifService.dispatchNotification(
      {
        eventType: 'CLAIM_SUBMITTED',
        companyId: compA,
        category: 'claims',
        title: 'New Monthly Claim Submitted',
        message: 'Alpha Emp 1 submitted a monthly claim for 2026-12.',
        entityType: 'claim',
        entityId: 'CLM-1',
        actionUrl: '/manager-claims',
        idempotencyKey: `claim_sub:${compA}:CLM-1:v1`,
      },
      mgrApprovers,
      { db }
    );
    assert.equal(claimRes[0].delivered, 1);

    const billingRes = await notifService.dispatchNotification(
      {
        eventType: 'SUBSCRIPTION_INVOICE_ISSUED',
        companyId: compA,
        category: 'billing',
        title: 'Subscription Invoice Issued — INV-001',
        message: 'Invoice INV-001 has been issued.',
        entityType: 'invoice',
        entityId: 'INV-001',
        actionUrl: '/settings?tab=billing',
        idempotencyKey: `inv:${compA}:INV-001`,
      },
      adminsA,
      { db }
    );
    assert.equal(billingRes[0].delivered, 1);

    const saRes = await notifService.dispatchNotification(
      {
        eventType: 'PAYMENT_VERIFICATION_REQUIRED',
        companyId: 'PLATFORM',
        scope: 'platform',
        category: 'billing',
        title: 'Payment Verification Required — INV-001',
        message: 'Alpha Co submitted payment proof.',
        entityType: 'invoice',
        entityId: 'INV-001',
        actionUrl: '/super-admin-dashboard?tab=billing',
        idempotencyKey: `pay_verify:${suffix}:INV-001`,
      },
      superAdmins.filter((r) => r.uid === uidSa1 || r.uid === uidSa2),
      { db }
    );
    assert.equal(saRes[0].delivered, 2);

    const empNotifId = notifService.makeNotificationId(`leave_dec:${compA}:LR-1:Approved`, uidEmpA);
    const sa1NotifId = notifService.makeNotificationId(`pay_verify:${suffix}:INV-001`, uidSa1);
    const sa2NotifId = notifService.makeNotificationId(`pay_verify:${suffix}:INV-001`, uidSa2);

    // 3. Duplicate prevention + read-state preservation
    await db.doc(`companies/${compA}/notifications/${empNotifId}`).update({
      read: true,
      readAt: '2026-12-18T11:00:00.000Z',
    });
    const dupRes = await notifService.dispatchNotification(
      {
        eventType: 'LEAVE_APPROVED',
        companyId: compA,
        category: 'leave',
        title: 'Leave Request Approved',
        message: 'Duplicate retry',
        idempotencyKey: `leave_dec:${compA}:LR-1:Approved`,
      },
      [emp1Rec],
      { db }
    );
    assert.equal(dupRes[0].skippedDuplicate, 1);
    assert.equal(dupRes[0].delivered, 0);
    const afterDup = (await db.doc(`companies/${compA}/notifications/${empNotifId}`).get()).data();
    assert.equal(afterDup.read, true);
    assert.equal(afterDup.readAt, '2026-12-18T11:00:00.000Z');
    // Reset to unread for rule update test below
    await db.doc(`companies/${compA}/notifications/${empNotifId}`).update({ read: false, readAt: null });

    // 4. Empty-state query for user with no notifications (EMP2)
    const emptySnap = await db
      .collection(`companies/${compA}/notifications`)
      .where('recipientUid', '==', uidEmpA2)
      .get();
    assert.equal(emptySnap.size, 0);

    // 5. All 9 Firestore Security Rules Checks
    const { doc, getDoc, setDoc, updateDoc, deleteDoc, collection, query, where, orderBy, limit, getDocs } = await import('firebase/firestore');

    const ctxEmpA = testEnv.authenticatedContext(uidEmpA, { companyId: compA, employeeId: 'EMP1', role: 'employee' }).firestore();
    const ctxEmpA2 = testEnv.authenticatedContext(uidEmpA2, { companyId: compA, employeeId: 'EMP2', role: 'employee' }).firestore();
    const ctxAdmA = testEnv.authenticatedContext(uidAdmA, { companyId: compA, employeeId: 'ADM1', role: 'admin' }).firestore();
    const ctxAdmB = testEnv.authenticatedContext(uidAdmB, { companyId: compB, employeeId: 'ADMB', role: 'admin' }).firestore();
    const ctxSa1 = testEnv.authenticatedContext(uidSa1, { role: 'super_admin', superAdminId: sa1Id }).firestore();
    const ctxSa2 = testEnv.authenticatedContext(uidSa2, { role: 'super_admin', superAdminId: sa2Id }).firestore();

    // Rule 1: Authorized recipient read (get + bounded query)
    await assertSucceeds(getDoc(doc(ctxEmpA, `companies/${compA}/notifications/${empNotifId}`)));
    const ownQuerySnap = await assertSucceeds(
      getDocs(
        query(
          collection(ctxEmpA, `companies/${compA}/notifications`),
          where('recipientUid', '==', uidEmpA),
          orderBy('createdAt', 'desc'),
          limit(50)
        )
      )
    );
    assert.equal(ownQuerySnap.size, 1);

    // Rule 2: Unauthorized recipient read denied (same company, including Company Admin reading employee's notif)
    await assertFails(getDoc(doc(ctxEmpA2, `companies/${compA}/notifications/${empNotifId}`)));
    await assertFails(getDoc(doc(ctxAdmA, `companies/${compA}/notifications/${empNotifId}`)));

    // Rule 3: Cross-tenant read denied
    await assertFails(getDoc(doc(ctxAdmB, `companies/${compA}/notifications/${empNotifId}`)));

    // Rule 4: Super Admin scope enforcement
    await assertSucceeds(getDoc(doc(ctxSa1, `companies/PLATFORM/notifications/${sa1NotifId}`)));
    await assertFails(getDoc(doc(ctxSa1, `companies/PLATFORM/notifications/${sa2NotifId}`)));
    await assertSucceeds(getDoc(doc(ctxSa2, `companies/PLATFORM/notifications/${sa2NotifId}`)));
    await assertFails(getDoc(doc(ctxSa2, `companies/PLATFORM/notifications/${sa1NotifId}`)));
    await assertFails(getDoc(doc(ctxSa1, `companies/${compA}/notifications/${empNotifId}`)));
    await assertFails(getDoc(doc(ctxAdmA, `companies/PLATFORM/notifications/${sa1NotifId}`)));

    // Rule 5: Client creation denied
    await assertFails(
      setDoc(doc(ctxEmpA, `companies/${compA}/notifications/forged_1`), {
        recipientUid: uidEmpA,
        companyId: compA,
        title: 'Forged',
        read: false,
        createdAt: new Date().toISOString(),
      })
    );
    await assertFails(
      setDoc(doc(ctxSa1, `companies/PLATFORM/notifications/forged_sa`), {
        recipientUid: uidSa1,
        companyId: 'PLATFORM',
        title: 'Forged SA',
        read: false,
        createdAt: new Date().toISOString(),
      })
    );

    // Rule 6: Client content modification denied
    await assertFails(
      updateDoc(doc(ctxEmpA, `companies/${compA}/notifications/${empNotifId}`), { title: 'Tampered' })
    );
    await assertFails(
      updateDoc(doc(ctxEmpA, `companies/${compA}/notifications/${empNotifId}`), { recipientUid: uidEmpA2 })
    );
    await assertFails(
      updateDoc(doc(ctxEmpA, `companies/${compA}/notifications/${empNotifId}`), { actionUrl: 'https://evil.com' })
    );

    // Rule 7: Valid mark-read accepted (tenant + PLATFORM) and persists
    const readTs = new Date().toISOString();
    await assertSucceeds(
      updateDoc(doc(ctxEmpA, `companies/${compA}/notifications/${empNotifId}`), { read: true, readAt: readTs })
    );
    await assertSucceeds(
      updateDoc(doc(ctxSa1, `companies/PLATFORM/notifications/${sa1NotifId}`), { read: true, readAt: readTs })
    );
    const persisted = (await db.doc(`companies/${compA}/notifications/${empNotifId}`).get()).data();
    assert.equal(persisted.read, true);
    assert.equal(persisted.readAt, readTs);

    // Rule 8: Invalid field update denied (wrong type, extra field, or other user)
    await assertFails(
      updateDoc(doc(ctxEmpA, `companies/${compA}/notifications/${empNotifId}`), { read: 'yes' })
    );
    await assertFails(
      updateDoc(doc(ctxEmpA, `companies/${compA}/notifications/${empNotifId}`), { readAt: 12345 })
    );
    await assertFails(
      updateDoc(doc(ctxEmpA, `companies/${compA}/notifications/${empNotifId}`), { read: true, extra: 'nope' })
    );
    await assertFails(
      updateDoc(doc(ctxEmpA2, `companies/${compA}/notifications/${empNotifId}`), { read: true, readAt: readTs })
    );

    // Rule 9: Delete denied
    await assertFails(deleteDoc(doc(ctxEmpA, `companies/${compA}/notifications/${empNotifId}`)));
    await assertFails(deleteDoc(doc(ctxAdmA, `companies/${compA}/notifications/${empNotifId}`)));
    await assertFails(deleteDoc(doc(ctxSa1, `companies/PLATFORM/notifications/${sa1NotifId}`)));
  } finally {
    await testEnv.cleanup();
  }
});
