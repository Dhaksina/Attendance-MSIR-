import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const jiti = require('jiti')(import.meta.url);

const dbServiceMod = jiti('../src/services/dbService.ts');
const claimsDbMod = jiti('../src/services/claimsDbService.ts');

const hasEmulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST);

function parseHostPort(raw, defaultHost, defaultPort) {
  if (!raw) return { host: defaultHost, port: defaultPort };
  const [host, port] = raw.split(':');
  return { host: host || defaultHost, port: Number(port || defaultPort) };
}

test('B4.5 Static & Index Checks: fieldOverrides exempt large nested blobs and 12/12 API limit preserved', () => {
  const indexesJson = JSON.parse(fs.readFileSync(path.resolve('firestore.indexes.json'), 'utf8'));
  const overrides = indexesJson.fieldOverrides || [];
  const hasOverride = (group, field) =>
    overrides.some((o) => o.collectionGroup === group && o.fieldPath === field && Array.isArray(o.indexes) && o.indexes.length === 0);

  assert.equal(hasOverride('audit_logs', 'before'), true);
  assert.equal(hasOverride('audit_logs', 'after'), true);
  assert.equal(hasOverride('audit_logs', 'details'), true);
  assert.equal(hasOverride('claims', 'visits'), true);
  assert.equal(hasOverride('settings', 'policyVersions'), true);

  const claimsSrc = fs.readFileSync(path.resolve('src/services/claimsDbService.ts'), 'utf8');
  assert.ok(claimsSrc.includes("key: 'claims_recent'"));
  assert.ok(claimsSrc.includes("key: 'claims_unresolved'"));
  assert.equal(claimsSrc.includes("key: 'claims_mgr_approved'"), false);
  assert.equal(claimsSrc.includes("key: 'claims_returned'"), false);
});

test('B4.5 Emulator: Today-only Admin attendance, historical fetch, bounded Comp-Off, and 2-query Claims listener', { skip: !hasEmulator }, async () => {
  const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'attendancemsir';
  const { host: fsHost, port: fsPort } = parseHostPort(process.env.FIRESTORE_EMULATOR_HOST, '127.0.0.1', 8080);
  const { host: authHost, port: authPort } = parseHostPort(process.env.FIREBASE_AUTH_EMULATOR_HOST, '127.0.0.1', 9099);

  const { getAdminAuth, getAdminDb } = jiti('../api/_lib/firebaseAdmin.ts');
  const adminDb = getAdminDb();
  const adminAuth = getAdminAuth();
  const { initializeApp, deleteApp } = jiti('firebase/app');
  const { getAuth, connectAuthEmulator, signInWithCustomToken } = jiti('firebase/auth');
  const { getFirestore, connectFirestoreEmulator } = jiti('firebase/firestore');

  const suffix = `B45_${Date.now()}`;
  const compA = `COMP_A_${suffix}`;
  const compB = `COMP_B_${suffix}`;
  const uidAdmA = `uid_adm_a_${suffix}`;
  const uidMgrA = `uid_mgr_a_${suffix}`;
  const uidEmpA = `uid_emp_a_${suffix}`;
  const uidEmpB = `uid_emp_b_${suffix}`;
  const apps = [];

  const createAuthedFirestore = async (name, uid, claims) => {
    await adminAuth.createUser({ uid }).catch(() => {});
    await adminAuth.setCustomUserClaims(uid, claims);
    const token = await adminAuth.createCustomToken(uid, claims);
    const app = initializeApp({ apiKey: 'emulator-key', projectId: PROJECT_ID }, `${name}_${suffix}`);
    apps.push(app);
    const auth = getAuth(app);
    connectAuthEmulator(auth, `http://${authHost}:${authPort}`, { disableWarnings: true });
    await signInWithCustomToken(auth, token);
    const db = getFirestore(app);
    connectFirestoreEmulator(db, fsHost, fsPort);
    return db;
  };

  try {
    await adminDb.doc(`companies/${compA}`).set({
      companyId: compA,
      companyName: 'B45 Alpha',
      status: 'Active',
      packageType: 'HRMS + Claims',
      claimsEnabled: true,
    });
    await adminDb.doc(`companies/${compB}`).set({
      companyId: compB,
      companyName: 'B45 Beta',
      status: 'Active',
      packageType: 'HRMS + Claims',
      claimsEnabled: true,
    });

    await adminDb.doc(`companies/${compA}/employees/ADM1`).set({ id: 'ADM1', companyId: compA, role: 'admin', status: 'Active', authUid: uidAdmA });
    await adminDb.doc(`companies/${compA}/employees/MGR1`).set({ id: 'MGR1', companyId: compA, role: 'manager', status: 'Active', authUid: uidMgrA });
    await adminDb.doc(`companies/${compA}/employees/EMP1`).set({ id: 'EMP1', companyId: compA, role: 'employee', status: 'Active', authUid: uidEmpA, managerEmployeeId: 'MGR1' });
    await adminDb.doc(`companies/${compB}/employees/EMPB`).set({ id: 'EMPB', companyId: compB, role: 'employee', status: 'Active', authUid: uidEmpB });

    const todayStr = '2026-12-18';
    const yesterdayStr = '2026-12-17';
    await adminDb.doc(`companies/${compA}/attendance/EMP1_${todayStr}`).set({ id: `EMP1_${todayStr}`, companyId: compA, employeeId: 'EMP1', managerEmployeeId: 'MGR1', date: todayStr, status: 'Present' });
    await adminDb.doc(`companies/${compA}/attendance/EMP1_${yesterdayStr}`).set({ id: `EMP1_${yesterdayStr}`, companyId: compA, employeeId: 'EMP1', managerEmployeeId: 'MGR1', date: yesterdayStr, status: 'Present' });
    await adminDb.doc(`companies/${compB}/attendance/EMPB_${todayStr}`).set({ id: `EMPB_${todayStr}`, companyId: compB, employeeId: 'EMPB', date: todayStr, status: 'Present' });

    await adminDb.doc(`companies/${compA}/comp_off_ledger/CO_OLD_AVAIL`).set({ id: 'CO_OLD_AVAIL', companyId: compA, employeeId: 'EMP1', managerEmployeeId: 'MGR1', earnedDate: '2025-01-05', status: 'Available' });
    await adminDb.doc(`companies/${compA}/comp_off_ledger/CO_RECENT_USED`).set({ id: 'CO_RECENT_USED', companyId: compA, employeeId: 'EMP1', managerEmployeeId: 'MGR1', earnedDate: '2026-12-13', status: 'Used' });
    await adminDb.doc(`companies/${compA}/comp_off_payouts/COP_1`).set({ id: 'COP_1', companyId: compA, employeeId: 'EMP1', managerEmployeeId: 'MGR1', monthKey: '2026-11', totalPayoutPaise: 150000 });
    await adminDb.doc(`companies/${compA}/comp_off_payouts/COP_2`).set({ id: 'COP_2', companyId: compA, employeeId: 'EMP1', managerEmployeeId: 'MGR1', monthKey: '2026-10', totalPayoutPaise: 120000 });

    await adminDb.doc(`companies/${compA}/claims/CLM_OLD_PEND`).set({ id: 'CLM_OLD_PEND', companyId: compA, employeeId: 'EMP1', managerEmployeeId: 'MGR1', claimMonthKey: '2025-05', status: 'Pending' });
    await adminDb.doc(`companies/${compA}/claims/CLM_OLD_MGR`).set({ id: 'CLM_OLD_MGR', companyId: compA, employeeId: 'EMP1', managerEmployeeId: 'MGR1', claimMonthKey: '2025-06', status: 'Manager Approved' });
    await adminDb.doc(`companies/${compA}/claims/CLM_OLD_SETTLED`).set({ id: 'CLM_OLD_SETTLED', companyId: compA, employeeId: 'EMP1', managerEmployeeId: 'MGR1', claimMonthKey: '2025-02', status: 'Settled' });
    await adminDb.doc(`companies/${compA}/claims/CLM_RECENT_SETTLED`).set({ id: 'CLM_RECENT_SETTLED', companyId: compA, employeeId: 'EMP1', managerEmployeeId: 'MGR1', claimMonthKey: '2026-12', status: 'Settled' });
    await adminDb.doc(`companies/${compB}/claims/CLM_OTHER_CO`).set({ id: 'CLM_OTHER_CO', companyId: compB, employeeId: 'EMPB', claimMonthKey: '2026-12', status: 'Pending' });

    const admADb = await createAuthedFirestore('admA', uidAdmA, { companyId: compA, employeeId: 'ADM1', role: 'admin' });
    const mgrADb = await createAuthedFirestore('mgrA', uidMgrA, { companyId: compA, employeeId: 'MGR1', role: 'manager' });
    const empADb = await createAuthedFirestore('empA', uidEmpA, { companyId: compA, employeeId: 'EMP1', role: 'employee' });

    // 1. Admin today-only live attendance listener receives ONLY today's record
    const liveAtt = await new Promise((resolve, reject) => {
      let unsub = () => {};
      const timer = setTimeout(() => { unsub(); reject(new Error('Attendance listener timeout')); }, 5000);
      unsub = dbServiceMod.dbService.subscribeToAttendance(
        { companyId: compA, role: 'admin', employeeId: 'ADM1' },
        (rows) => {
          clearTimeout(timer);
          unsub();
          resolve(rows);
        },
        { todayOnlyDate: todayStr, dbOverride: admADb, onError: reject }
      );
    });
    assert.deepEqual(liveAtt.map((r) => r.id), [`EMP1_${todayStr}`]);

    // 2. Historical attendance retrieval across >pageSize pages (12 docs, pageSize=5 -> 3 pages) has 0 missing, 0 duplicates
    for (let i = 1; i <= 10; i++) {
      const d = `2026-11-${String(i).padStart(2, '0')}`;
      await adminDb.doc(`companies/${compA}/attendance/EMP1_${d}`).set({
        id: `EMP1_${d}`,
        companyId: compA,
        employeeId: 'EMP1',
        managerEmployeeId: 'MGR1',
        date: d,
        status: 'Present',
      });
    }
    let attStats = null;
    const histAtt = await dbServiceMod.dbService.getAttendanceRecords(
      { companyId: compA, role: 'admin', employeeId: 'ADM1' },
      { startDate: '2026-11-01', endDate: todayStr, pageSize: 5, dbOverride: admADb, onStats: (s) => { attStats = s; } }
    );
    assert.equal(histAtt.length, 12);
    assert.equal(new Set(histAtt.map((r) => r.id)).size, 12);
    assert.ok(attStats && attStats.pagesFetched === 3, `Expected 3 pages, got ${attStats?.pagesFetched}`);

    // 3. >100 Comp-Off records: 105 old Used + 5 old Available -> all 5 Available remain visible under pageSize: 100, and full history returns all 110+
    const batch = adminDb.batch();
    for (let i = 1; i <= 105; i++) {
      const id = `CO_BULK_USED_${String(i).padStart(3, '0')}`;
      batch.set(adminDb.doc(`companies/${compA}/comp_off_ledger/${id}`), {
        id,
        companyId: compA,
        employeeId: 'EMP1',
        managerEmployeeId: 'MGR1',
        earnedDate: '2025-02-01',
        status: 'Used',
      });
    }
    for (let i = 1; i <= 5; i++) {
      const id = `CO_BULK_AVAIL_${i}`;
      batch.set(adminDb.doc(`companies/${compA}/comp_off_ledger/${id}`), {
        id,
        companyId: compA,
        employeeId: 'EMP1',
        managerEmployeeId: 'MGR1',
        earnedDate: '2025-01-10',
        status: 'Available',
      });
    }
    await batch.commit();

    const liveCo = await new Promise((resolve, reject) => {
      let unsub = () => {};
      const timer = setTimeout(() => { unsub(); reject(new Error('Comp-Off ledger timeout')); }, 5000);
      unsub = dbServiceMod.dbService.subscribeToCompOffLedger(
        { companyId: compA, role: 'admin', employeeId: 'ADM1' },
        (rows) => {
          if (rows.some((c) => c.id === 'CO_BULK_AVAIL_5') && rows.some((c) => c.id === 'CO_RECENT_USED')) {
            clearTimeout(timer);
            unsub();
            resolve(rows);
          }
        },
        { pageSize: 100, dbOverride: admADb, onError: reject }
      );
    });
    const availCount = liveCo.filter((c) => c.status === 'Available').length;
    assert.equal(availCount, 6, 'All 6 Available Comp-Off credits (CO_OLD_AVAIL + 5 bulk) must be present');

    const fullCoHist = await dbServiceMod.dbService.getCompOffLedgerHistory(
      { companyId: compA, role: 'admin', employeeId: 'ADM1' },
      { pageSize: 50, dbOverride: admADb }
    );
    assert.equal(fullCoHist.length, 112);
    assert.equal(new Set(fullCoHist.map((c) => c.id)).size, 112);

    const livePayouts = await new Promise((resolve, reject) => {
      let unsub = () => {};
      const timer = setTimeout(() => { unsub(); reject(new Error('Comp-Off payouts timeout')); }, 5000);
      unsub = dbServiceMod.dbService.subscribeToCompOffPayouts(
        { companyId: compA, role: 'admin', employeeId: 'ADM1' },
        (rows) => {
          clearTimeout(timer);
          unsub();
          resolve(rows);
        },
        { pageSize: 1, dbOverride: admADb, onError: reject }
      );
    });
    assert.equal(livePayouts.length, 1);
    assert.equal(livePayouts[0].id, 'COP_1');

    // 4. Consolidated 2-query Claims listener: every unresolved status (incl. Submitted, Partially Paid) + recent Settled returned ONCE, no duplicates, tenant-isolated
    await adminDb.doc(`companies/${compA}/claims/CLM_OLD_SUBMITTED`).set({ id: 'CLM_OLD_SUBMITTED', companyId: compA, employeeId: 'EMP1', managerEmployeeId: 'MGR1', claimMonthKey: '2025-03', status: 'Submitted' });
    await adminDb.doc(`companies/${compA}/claims/CLM_OLD_PART_PAID`).set({ id: 'CLM_OLD_PART_PAID', companyId: compA, employeeId: 'EMP1', managerEmployeeId: 'MGR1', claimMonthKey: '2025-04', status: 'Partially Paid' });
    await adminDb.doc(`companies/${compA}/claims/CLM_RECENT_SUBMITTED`).set({ id: 'CLM_RECENT_SUBMITTED', companyId: compA, employeeId: 'EMP1', managerEmployeeId: 'MGR1', claimMonthKey: '2026-12', status: 'Submitted' });

    for (const [label, scope, dbCtx] of [
      ['Admin', { companyId: compA, role: 'admin', employeeId: 'ADM1' }, admADb],
      ['Manager', { companyId: compA, role: 'manager', employeeId: 'MGR1' }, mgrADb],
      ['Employee', { companyId: compA, role: 'employee', employeeId: 'EMP1' }, empADb],
    ]) {
      const claims = await new Promise((resolve, reject) => {
        let unsub = () => {};
        const timer = setTimeout(() => { unsub(); reject(new Error(`${label} claims timeout`)); }, 5000);
        unsub = claimsDbMod.claimsDbService.subscribeToClaims(
          scope,
          (rows) => {
            if (
              rows.some((c) => c.id === 'CLM_OLD_PEND') &&
              rows.some((c) => c.id === 'CLM_OLD_SUBMITTED') &&
              rows.some((c) => c.id === 'CLM_OLD_PART_PAID') &&
              rows.some((c) => c.id === 'CLM_RECENT_SUBMITTED') &&
              rows.some((c) => c.id === 'CLM_RECENT_SETTLED')
            ) {
              clearTimeout(timer);
              unsub();
              resolve(rows);
            }
          },
          { recentMonthKey: '2026-10', dbOverride: dbCtx, onError: reject }
        );
      });
      const ids = claims.map((c) => c.id);
      assert.equal(ids.length, new Set(ids).size, `${label}: duplicate claim returned across 2-query buckets`);
      assert.equal(claims.some((c) => c.id === 'CLM_OLD_SETTLED'), false);
      assert.equal(claims.some((c) => c.id === 'CLM_OTHER_CO'), false);
    }
  } finally {
    await Promise.all(apps.map((a) => deleteApp(a).catch(() => {})));
  }
});
