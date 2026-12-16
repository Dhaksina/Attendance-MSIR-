import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const jiti = require('jiti')(import.meta.url);

const claimsDbMod = jiti('../src/services/claimsDbService.ts');
const dbServiceMod = jiti('../src/services/dbService.ts');

const claimsDbService = claimsDbMod.claimsDbService;
const dbService = dbServiceMod.dbService;
const hasEmulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST);

test('Phase S2.4 Unit 1: Manager chunkIds(3) stays within Firestore Rules 10 get()/exists() evaluation limit (cannot increase to 30 without rule redesign)', () => {
  // firestore.rules uses 1 get() for claimsEnabledForCompany + 2 calls (exists+get) for isActiveMember
  // + 2 calls (exists+get) per employeeId in isAssignedManager: 3 + 2*3 = 9 <= 10 Firestore Rules limit.
  assert.equal(claimsDbMod.CLAIMS_IN_CHUNK_SIZE, 3);
  const tenEmployees = Array.from({ length: 10 }, (_, i) => `EMP_${i + 1}`);
  const chunks = claimsDbMod.chunkIds(tenEmployees);
  assert.equal(chunks.length, 4); // 3 + 3 + 3 + 1
  assert.ok(chunks.every((c) => c.length <= 3));
});

test(
  'Phase S2.4 Emulator Integration: Claims, Advances, Payments, Site Allowance, Revisions, Comp Off Ledger & Payouts (105 docs) + Security',
  { skip: !hasEmulator && 'Firebase Emulators not active' },
  async () => {
    const adminMod = jiti('../api/_lib/firebaseAdmin.ts');
    const adminDb = adminMod.getAdminDb();
    const adminAuth = adminMod.getAdminAuth();
    const { initializeApp, deleteApp } = jiti('firebase/app');
    const { getAuth, connectAuthEmulator, signInWithCustomToken } = jiti('firebase/auth');
    const { getFirestore, connectFirestoreEmulator } = jiti('firebase/firestore');

    const [fsHost, fsPortStr] = process.env.FIRESTORE_EMULATOR_HOST.split(':');
    const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
    const projectId = process.env.FIREBASE_PROJECT_ID || 'attendancemsir';
    const apps = [];

    const createClientDb = async (uid, claims) => {
      const app = initializeApp(
        { apiKey: 'demo-api-key', projectId },
        `s24-${uid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      );
      apps.push(app);
      const auth = getAuth(app);
      connectAuthEmulator(auth, `http://${authHost}`, { disableWarnings: true });
      try {
        await adminAuth.createUser({ uid });
      } catch {
        // ignore existing
      }
      const token = await adminAuth.createCustomToken(uid, claims);
      await signInWithCustomToken(auth, token);
      const db = getFirestore(app);
      connectFirestoreEmulator(db, fsHost, Number(fsPortStr));
      return db;
    };

    const suffix = Date.now();
    const companyA = `S24_A_${suffix}`;
    const companyB = `S24_B_${suffix}`;
    const unsubs = [];

    try {
      // Enable HRMS + Claims on companyA
      await adminDb.doc(`companies/${companyA}`).set({
        companyId: companyA,
        companyName: 'S24 Test Co',
        packageType: 'HRMS + Claims',
        claimsEnabled: true,
      });

      // Seed employees: ADM1, M1, 35 team employees (E_01..E_35), and unassigned E_OTHER
      const empWrites = [
        {
          id: 'ADM1',
          companyId: companyA,
          employeeId: 'ADM1',
          authUid: `${companyA}_ADM1`,
          managerEmployeeId: null,
          status: 'Active',
          role: 'admin',
          authVersion: 1,
        },
        {
          id: 'M1',
          companyId: companyA,
          employeeId: 'M1',
          authUid: `${companyA}_M1`,
          managerEmployeeId: null,
          status: 'Active',
          role: 'manager',
          authVersion: 1,
        },
        {
          id: 'E_OTHER',
          companyId: companyA,
          employeeId: 'E_OTHER',
          authUid: `${companyA}_E_OTHER`,
          managerEmployeeId: null,
          status: 'Active',
          role: 'employee',
          authVersion: 1,
        },
      ];
      const teamIds = [];
      for (let i = 1; i <= 35; i++) {
        const empId = `E_${String(i).padStart(2, '0')}`;
        teamIds.push(empId);
        empWrites.push({
          id: empId,
          companyId: companyA,
          employeeId: empId,
          authUid: `${companyA}_${empId}`,
          managerEmployeeId: 'M1',
          status: 'Active',
          role: 'employee',
          authVersion: 1,
        });
      }
      for (const e of empWrites) {
        await adminDb.doc(`companies/${companyA}/employees/${e.id}`).set(e);
      }
      await adminDb.doc(`companies/${companyB}/employees/B1`).set({
        companyId: companyB,
        employeeId: 'B1',
        authUid: `${companyB}_B1`,
        status: 'Active',
        role: 'employee',
        authVersion: 1,
      });

      // 1. Seed Claims:
      // - CLM_RECENT (2026-12, E_01, Pending)
      // - CLM_LEGACY_NO_MGR (2026-11, E_35 in chunk 2, managerEmployeeId: null -> preserved by chunk(30)!)
      // - CLM_STALE_MGR (2026-11, E_02, managerEmployeeId: 'OLD_MGR' -> preserved by employeeId in chunk!)
      // - CLM_OLD_PENDING (2025-06, E_01, status: 'Pending' -> preserved by Pending queue!)
      // - CLM_OLD_PAID (2025-05, E_01, status: 'Paid' -> excluded from operational listener, available via paginated getClaims!)
      // - CLM_UNASSIGNED (2026-12, E_OTHER, Pending -> MUST NOT be visible to M1!)
      await Promise.all([
        adminDb.doc(`companies/${companyA}/claims/CLM_RECENT`).set({
          id: 'CLM_RECENT',
          companyId: companyA,
          employeeId: 'E_01',
          managerEmployeeId: 'M1',
          claimMonthKey: '2026-12',
          status: 'Pending',
          totalClaimedPaise: 50000,
        }),
        adminDb.doc(`companies/${companyA}/claims/CLM_LEGACY_NO_MGR`).set({
          id: 'CLM_LEGACY_NO_MGR',
          companyId: companyA,
          employeeId: 'E_35',
          managerEmployeeId: null,
          claimMonthKey: '2026-11',
          status: 'Approved',
          totalClaimedPaise: 25000,
        }),
        adminDb.doc(`companies/${companyA}/claims/CLM_STALE_MGR`).set({
          id: 'CLM_STALE_MGR',
          companyId: companyA,
          employeeId: 'E_02',
          managerEmployeeId: 'OLD_MGR',
          claimMonthKey: '2026-11',
          status: 'Manager Approved',
          totalClaimedPaise: 30000,
        }),
        adminDb.doc(`companies/${companyA}/claims/CLM_OLD_PENDING`).set({
          id: 'CLM_OLD_PENDING',
          companyId: companyA,
          employeeId: 'E_01',
          managerEmployeeId: 'M1',
          claimMonthKey: '2025-06',
          status: 'Pending',
          totalClaimedPaise: 15000,
        }),
        adminDb.doc(`companies/${companyA}/claims/CLM_OLD_APPROVED`).set({
          id: 'CLM_OLD_APPROVED',
          companyId: companyA,
          employeeId: 'E_01',
          managerEmployeeId: 'M1',
          claimMonthKey: '2025-04',
          status: 'Approved',
          totalClaimedPaise: 18000,
        }),
        adminDb.doc(`companies/${companyA}/claims/CLM_OLD_RETURNED`).set({
          id: 'CLM_OLD_RETURNED',
          companyId: companyA,
          employeeId: 'E_01',
          managerEmployeeId: 'M1',
          claimMonthKey: '2025-03',
          status: 'Returned',
          totalClaimedPaise: 12000,
        }),
        adminDb.doc(`companies/${companyA}/claims/CLM_OLD_PAID`).set({
          id: 'CLM_OLD_PAID',
          companyId: companyA,
          employeeId: 'E_01',
          managerEmployeeId: 'M1',
          claimMonthKey: '2025-05',
          status: 'Paid',
          totalClaimedPaise: 40000,
        }),
        adminDb.doc(`companies/${companyA}/claims/CLM_UNASSIGNED`).set({
          id: 'CLM_UNASSIGNED',
          companyId: companyA,
          employeeId: 'E_OTHER',
          managerEmployeeId: null,
          claimMonthKey: '2026-12',
          status: 'Pending',
          totalClaimedPaise: 10000,
        }),
      ]);

      // Seed Revisions & Audit Logs on CLM_RECENT
      await Promise.all([
        adminDb.doc(`companies/${companyA}/claims/CLM_RECENT/revisions/REV_1`).set({
          id: 'REV_1',
          companyId: companyA,
          claimId: 'CLM_RECENT',
          version: 1,
        }),
        adminDb.doc(`companies/${companyA}/claims/CLM_RECENT/revisions/REV_2`).set({
          id: 'REV_2',
          companyId: companyA,
          claimId: 'CLM_RECENT',
          version: 2,
        }),
        adminDb.doc(`companies/${companyA}/claims/CLM_RECENT/audit_logs/AUD_1`).set({
          id: 'AUD_1',
          companyId: companyA,
          claimId: 'CLM_RECENT',
          timestamp: '2026-12-01T10:00:00Z',
          action: 'Submitted',
        }),
      ]);

      // 2. Seed Advances: old Active (included), old Settled (excluded from operational, included in history), recent Settled (included)
      await Promise.all([
        adminDb.doc(`companies/${companyA}/advances/ADV_OLD_ACTIVE`).set({
          id: 'ADV_OLD_ACTIVE',
          companyId: companyA,
          employeeId: 'E_01',
          managerEmployeeId: 'M1',
          issuedDate: '2025-04-01',
          settlementStatus: 'Active',
          issuedPaise: 500000,
          outstandingPaise: 500000,
        }),
        adminDb.doc(`companies/${companyA}/advances/ADV_OLD_SETTLED`).set({
          id: 'ADV_OLD_SETTLED',
          companyId: companyA,
          employeeId: 'E_01',
          managerEmployeeId: 'M1',
          issuedDate: '2025-03-01',
          settlementStatus: 'Settled',
          issuedPaise: 200000,
          outstandingPaise: 0,
        }),
        adminDb.doc(`companies/${companyA}/advances/ADV_RECENT`).set({
          id: 'ADV_RECENT',
          companyId: companyA,
          employeeId: 'E_01',
          managerEmployeeId: 'M1',
          issuedDate: '2026-12-01',
          settlementStatus: 'Partially Settled',
          issuedPaise: 300000,
          outstandingPaise: 150000,
        }),
      ]);

      // 3. Seed Payments (integer paise preserved) & Site Allowance Runs (₹50 once/day = 5000 paise)
      await Promise.all([
        adminDb.doc(`companies/${companyA}/claim_payments/PAY_1`).set({
          id: 'PAY_1',
          companyId: companyA,
          claimId: 'CLM_OLD_PAID',
          employeeId: 'E_01',
          managerEmployeeId: 'M1',
          claimMonthKey: '2025-05',
          paidAt: '2025-06-05T10:00:00Z',
          amountPaid: 400,
          amountPaidPaise: 40000,
        }),
        adminDb.doc(`companies/${companyA}/claim_payments/PAY_2`).set({
          id: 'PAY_2',
          companyId: companyA,
          claimId: 'CLM_RECENT',
          employeeId: 'E_01',
          managerEmployeeId: 'M1',
          claimMonthKey: '2026-12',
          paidAt: '2026-12-10T10:00:00Z',
          amountPaid: 250,
          amountPaidPaise: 25000,
        }),
        adminDb.doc(`companies/${companyA}/site_allowance_runs/SA_1`).set({
          id: 'SA_1',
          companyId: companyA,
          employeeId: 'E_01',
          managerEmployeeId: 'M1',
          claimMonthKey: '2026-12',
          dailyRate: 50,
          dailyRatePaise: 5000,
          eligibleDaysCount: 1,
          generatedAmount: 50,
          generatedAmountPaise: 5000, // ₹50 once per day regardless of multiple sites
        }),
      ]);

      // 4. Seed Comp Off Ledger: old Available (must remain visible), old Paid (excluded operationally, present in history), recent Earned
      await Promise.all([
        adminDb.doc(`companies/${companyA}/comp_off_ledger/COFF_OLD_AVAIL`).set({
          id: 'COFF_OLD_AVAIL',
          companyId: companyA,
          employeeId: 'E_01',
          managerEmployeeId: 'M1',
          earnedDate: '2025-05-04',
          status: 'Available',
        }),
        adminDb.doc(`companies/${companyA}/comp_off_ledger/COFF_OLD_PAID`).set({
          id: 'COFF_OLD_PAID',
          companyId: companyA,
          employeeId: 'E_01',
          managerEmployeeId: 'M1',
          earnedDate: '2025-04-06',
          status: 'Paid',
        }),
        adminDb.doc(`companies/${companyA}/comp_off_ledger/COFF_RECENT`).set({
          id: 'COFF_RECENT',
          companyId: companyA,
          employeeId: 'E_01',
          managerEmployeeId: 'M1',
          earnedDate: '2026-12-06',
          status: 'Available',
        }),
      ]);

      // 5. Seed 105 Comp Off Payouts (multiple sharing monthKey '2026-11')
      const payoutBatch = adminDb.batch();
      for (let i = 1; i <= 105; i++) {
        const id = `PO_${String(i).padStart(3, '0')}`;
        const monthKey = i <= 10 ? '2026-11' : i <= 60 ? '2026-10' : '2026-09';
        payoutBatch.set(adminDb.doc(`companies/${companyA}/comp_off_payouts/${id}`), {
          id,
          companyId: companyA,
          employeeId: 'E_01',
          managerEmployeeId: 'M1',
          monthKey,
          totalPayoutPaise: 100000,
          totalPayoutAmount: 1000,
        });
      }
      await payoutBatch.commit();

      // Seed additional Payments & Site Allowance runs up to 105 each to verify >100 operational vs paginated history
      const finBatch = adminDb.batch();
      for (let i = 3; i <= 105; i++) {
        const pid = `PAY_${String(i).padStart(3, '0')}`;
        finBatch.set(adminDb.doc(`companies/${companyA}/claim_payments/${pid}`), {
          id: pid,
          companyId: companyA,
          claimId: 'CLM_OLD_PAID',
          employeeId: 'E_01',
          managerEmployeeId: 'M1',
          claimMonthKey: '2025-05',
          paidAt: `2025-06-${String((i % 28) + 1).padStart(2, '0')}T10:00:00Z`,
          amountPaid: 10,
          amountPaidPaise: 1000,
        });
      }
      for (let i = 2; i <= 105; i++) {
        const sid = `SA_${String(i).padStart(3, '0')}`;
        finBatch.set(adminDb.doc(`companies/${companyA}/site_allowance_runs/${sid}`), {
          id: sid,
          companyId: companyA,
          employeeId: 'E_01',
          managerEmployeeId: 'M1',
          claimMonthKey: i <= 50 ? '2025-08' : '2025-09',
          dailyRate: 50,
          dailyRatePaise: 5000,
          eligibleDaysCount: 1,
          generatedAmount: 50,
          generatedAmountPaise: 5000,
        });
      }
      await finBatch.commit();

      const admDb = await createClientDb(`${companyA}_ADM1`, {
        companyId: companyA,
        employeeId: 'ADM1',
        role: 'admin',
        authVersion: 1,
      });
      const mgrDb = await createClientDb(`${companyA}_M1`, {
        companyId: companyA,
        employeeId: 'M1',
        role: 'manager',
        authVersion: 1,
      });
      const empDb = await createClientDb(`${companyA}_E_01`, {
        companyId: companyA,
        employeeId: 'E_01',
        role: 'employee',
        authVersion: 1,
      });
      const compBDb = await createClientDb(`${companyB}_B1`, {
        companyId: companyB,
        employeeId: 'B1',
        role: 'employee',
        authVersion: 1,
      });

      // A. Manager active Claims listener: 35 employees -> 2 chunks (30+5), includes legacy null mgr, stale mgr, old Pending; excludes old Paid & unassigned
      let mgrClaims = [];
      let settleTimer = null;
      await new Promise((resolve, reject) => {
        const u = claimsDbService.subscribeToClaims(
          { companyId: companyA, role: 'manager', employeeId: 'M1', teamEmployeeIds: teamIds },
          (items) => {
            mgrClaims = items;
            clearTimeout(settleTimer);
            settleTimer = setTimeout(resolve, 200);
          },
          { recentMonthKey: '2026-10', dbOverride: mgrDb, onError: reject }
        );
        unsubs.push(u);
      });
      assert.deepEqual(
        mgrClaims.map((c) => c.id).sort(),
        [
          'CLM_LEGACY_NO_MGR',
          'CLM_OLD_APPROVED',
          'CLM_OLD_PENDING',
          'CLM_OLD_RETURNED',
          'CLM_RECENT',
          'CLM_STALE_MGR',
        ]
      );

      // Paid transition removes old Approved claim from unresolved operational listener
      await adminDb.doc(`companies/${companyA}/claims/CLM_OLD_APPROVED`).update({ status: 'Paid' });
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(
        mgrClaims.some((c) => c.id === 'CLM_OLD_APPROVED'),
        false
      );

      // B. Historical paginated Claims retrieval (Admin gets all 8 including CLM_OLD_PAID & CLM_OLD_APPROVED across pages)
      const allClaims = await claimsDbService.getClaims(
        { companyId: companyA, role: 'admin', employeeId: 'ADM1' },
        { pageSize: 2, throwOnError: true, dbOverride: admDb }
      );
      assert.equal(allClaims.length, 8);
      assert.ok(allClaims.some((c) => c.id === 'CLM_OLD_PAID'));

      // C. Revisions & Audit logs cursor pagination
      const revs = await claimsDbService.getClaimRevisions(
        { companyId: companyA, role: 'employee', employeeId: 'E_01' },
        'CLM_RECENT',
        { pageSize: 1, throwOnError: true, dbOverride: empDb }
      );
      assert.deepEqual(
        revs.map((r) => r.id),
        ['REV_2', 'REV_1']
      );
      const audits = await claimsDbService.getClaimAuditLogs(
        { companyId: companyA, role: 'employee', employeeId: 'E_01' },
        'CLM_RECENT',
        { pageSize: 1, throwOnError: true, dbOverride: empDb }
      );
      assert.equal(audits.length, 1);

      // D. Operational Advances (includes old Active + recent, excludes old Settled) vs Historical Advances (all 3)
      const opAdvances = await claimsDbService.getOperationalAdvances(
        { companyId: companyA, role: 'employee', employeeId: 'E_01' },
        { rollingStartDate: '2026-10-01', throwOnError: true, dbOverride: empDb }
      );
      assert.deepEqual(
        opAdvances.map((a) => a.id).sort(),
        ['ADV_OLD_ACTIVE', 'ADV_RECENT']
      );
      const histAdvances = await claimsDbService.getAdvances(
        { companyId: companyA, role: 'employee', employeeId: 'E_01' },
        { pageSize: 1, throwOnError: true, dbOverride: empDb }
      );
      assert.equal(histAdvances.length, 3);

      // E. Payments & Site Allowance (>100 operational cap vs complete paginated history; integer paise & ₹50/day preserved)
      const opPayments = await claimsDbService.getOperationalPayments(
        { companyId: companyA, role: 'admin', employeeId: 'ADM1' },
        { throwOnError: true, dbOverride: admDb }
      );
      assert.equal(opPayments.length, 100);
      const histPayments = await claimsDbService.getPayments(
        { companyId: companyA, role: 'admin', employeeId: 'ADM1' },
        { pageSize: 50, throwOnError: true, dbOverride: admDb }
      );
      assert.equal(histPayments.length, 105);
      assert.equal(histPayments.find((p) => p.id === 'PAY_1')?.amountPaidPaise, 40000);
      const opSaRuns = await claimsDbService.getOperationalSiteAllowanceRuns(
        { companyId: companyA, role: 'employee', employeeId: 'E_01' },
        { throwOnError: true, dbOverride: empDb }
      );
      assert.equal(opSaRuns.length, 100);
      const histSaRuns = await claimsDbService.getSiteAllowanceRuns(
        { companyId: companyA, role: 'employee', employeeId: 'E_01' },
        { pageSize: 50, throwOnError: true, dbOverride: empDb }
      );
      assert.equal(histSaRuns.length, 105);
      assert.equal(opSaRuns.find((r) => r.id === 'SA_1')?.generatedAmountPaise ?? histSaRuns.find((r) => r.id === 'SA_1')?.generatedAmountPaise, 5000);

      // F. Comp Off Ledger: operational keeps old Available + recent, excludes old Paid; history paginates all 3
      const opCoff = await dbService.getCompOffLedger(
        { companyId: companyA, role: 'employee', employeeId: 'E_01' },
        { rollingStartDate: '2026-10-15', throwOnError: true, dbOverride: empDb }
      );
      assert.deepEqual(
        opCoff.map((c) => c.id).sort(),
        ['COFF_OLD_AVAIL', 'COFF_RECENT']
      );
      const histCoff = await dbService.getCompOffLedgerHistory(
        { companyId: companyA, role: 'employee', employeeId: 'E_01' },
        { pageSize: 1, throwOnError: true, dbOverride: empDb }
      );
      assert.equal(histCoff.length, 3);

      // G. Comp Off Payouts: latest 100 ordered by monthKey desc, documentId asc; history paginates all 105 across 2 pages!
      const latest100Payouts = await dbService.getCompOffPayouts(
        { companyId: companyA, role: 'admin', employeeId: 'ADM1' },
        { pageSize: 100, throwOnError: true, dbOverride: admDb }
      );
      assert.equal(latest100Payouts.length, 100);
      assert.equal(latest100Payouts[0].monthKey, '2026-11');
      assert.equal(latest100Payouts[0].id, 'PO_001');

      let payoutStats = null;
      const all105Payouts = await dbService.getCompOffPayoutsHistory(
        { companyId: companyA, role: 'admin', employeeId: 'ADM1' },
        {
          pageSize: 100,
          throwOnError: true,
          dbOverride: admDb,
          onStats: (s) => {
            payoutStats = s;
          },
        }
      );
      assert.equal(all105Payouts.length, 105);
      assert.equal(new Set(all105Payouts.map((p) => p.id)).size, 105);
      assert.equal(payoutStats.pagesFetched, 2);

      // H. Cross-company rejection by firestore.rules
      await assert.rejects(() =>
        claimsDbService.getClaims(
          { companyId: companyA, role: 'employee', employeeId: 'E_01' },
          { throwOnError: true, dbOverride: compBDb }
        )
      );
      await assert.rejects(() =>
        dbService.getCompOffLedger(
          { companyId: companyA, role: 'employee', employeeId: 'E_01' },
          { throwOnError: true, dbOverride: compBDb }
        )
      );
    } finally {
      unsubs.forEach((u) => {
        try {
          u();
        } catch {
          // ignore
        }
      });
      await Promise.allSettled(apps.map((a) => deleteApp(a)));
    }
  }
);
