import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const jiti = require('jiti')(import.meta.url);

const dbServiceMod = jiti('../src/services/dbService.ts');
const monthlyReportMod = jiti('../src/utils/monthlyAttendanceReport.ts');
const historicalHookMod = jiti('../src/utils/useHistoricalReportData.ts');

const dbService = dbServiceMod.dbService;
const hasEmulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST);

function buildSyntheticEmployees(count, companyId, managerId = 'M1') {
  const list = [];
  for (let i = 1; i <= count; i++) {
    const empId = `EMP_${String(i).padStart(4, '0')}`;
    list.push({
      id: empId,
      companyId,
      employeeId: empId,
      name: `Employee ${i}`,
      fullName: `Employee ${i}`,
      role: 'employee',
      managerEmployeeId: i <= Math.ceil(count / 2) ? managerId : null,
      department: i % 2 === 0 ? 'Engineering' : 'Operations',
      designation: 'Associate',
      joiningDate: '2025-01-01',
      status: 'Active',
    });
  }
  return list;
}

test('Phase S2.3 Unit 1: Large-tenant aggregation & exports (100, 500, 1,000 employees) with cycle=26, archived policy, overlapping leave & UI pagination', () => {
  const archivedPolicy = {
    shiftStart: '10:00',
    shiftEnd: '18:30',
    gracePeriodMinutes: 15,
    absenceProcessingDelayMinutes: 30,
    attendanceGoLiveDate: '2025-01-01',
    attendanceCycleStartDay: 26,
    timezone: 'America/New_York',
    weeklyOffDays: [0, 6],
    holidays: [],
    policyVersions: [
      {
        versionId: 'v_2025_arch',
        effectiveFrom: '2025-01-01',
        shiftStart: '09:00',
        shiftEnd: '17:30',
        gracePeriodMinutes: 10,
        absenceProcessingDelayMinutes: 30,
        attendanceGoLiveDate: '2025-01-01',
        attendanceCycleStartDay: 26,
        timezone: 'America/New_York',
        weeklyOffDays: [0],
        holidays: [],
      },
      {
        versionId: 'v_2026_nov',
        effectiveFrom: '2026-11-01',
        shiftStart: '10:00',
        shiftEnd: '18:30',
        gracePeriodMinutes: 15,
        absenceProcessingDelayMinutes: 30,
        attendanceGoLiveDate: '2025-01-01',
        attendanceCycleStartDay: 26,
        timezone: 'America/New_York',
        weeklyOffDays: [0, 6],
        holidays: [],
      },
    ],
  };

  for (const size of [100, 500, 1000]) {
    const t0 = performance.now();
    const employees = buildSyntheticEmployees(size, 'COMP_SCALE');
    // Seed 1 attendance record + 1 overlapping leave + 1 regularization for EMP_0001 in Aug 2026 cycle (2026-07-26..2026-08-25)
    const historicalRecords = employees.map((e) => ({
      id: `${e.employeeId}_2026-08-10`,
      companyId: 'COMP_SCALE',
      employeeId: e.employeeId,
      date: '2026-08-10',
      checkInTime: '09:00',
      checkOutTime: '17:45',
      status: 'Present',
    }));
    const leaves = [
      // Starts before cycle (07-24) and ends inside (07-28)
      {
        id: 'LV_START_BEFORE',
        companyId: 'COMP_SCALE',
        employeeId: 'EMP_0001',
        leaveType: 'CL',
        fromDate: '2026-07-24',
        toDate: '2026-07-28',
        days: 5,
        status: 'Approved',
      },
      // Spans both boundaries (07-20..08-28) for EMP_0002
      {
        id: 'LV_SPAN_BOTH',
        companyId: 'COMP_SCALE',
        employeeId: 'EMP_0002',
        leaveType: 'SL',
        fromDate: '2026-07-20',
        toDate: '2026-08-28',
        days: 40,
        status: 'Approved',
      },
    ];
    const regularizations = [
      {
        id: 'REG_0001',
        companyId: 'COMP_SCALE',
        employeeId: 'EMP_0001',
        date: '2026-08-11',
        status: 'Approved',
      },
    ];

    const summaries = monthlyReportMod.calculateAllEmployeesMonthlyAttendance({
      employees,
      leaves,
      regularizations,
      historicalRecords,
      year: 2026,
      month: 7, // August 2026 (cycle 2026-07-26..2026-08-25)
      systemDate: new Date('2026-12-16T00:00:00Z'),
      calendarPolicy: archivedPolicy,
    });

    assert.equal(summaries.length, size);
    const emp1 = summaries.find((s) => s.employeeId === 'EMP_0001');
    assert.ok(emp1);
    assert.equal(emp1.periodStartDate, '2026-07-26');
    assert.equal(emp1.periodEndDate, '2026-08-25');
    assert.equal(emp1.daysPresent, 2); // 08-10 Present + 08-11 Approved Reg
    assert.equal(emp1.approvedRegularizations, 1);
    assert.ok(emp1.approvedPaidLeaveDays >= 2);

    // UI pagination slice (50 rows) must NOT truncate CSV/XLSX exports
    const uiPage1 = summaries.slice(0, 50);
    assert.equal(uiPage1.length, 50);
    const csv = monthlyReportMod.generateMonthlyAttendanceCSV(summaries, 7, 2026);
    const csvLines = csv.trim().split('\n');
    assert.equal(csvLines.length, size + 1); // header + all rows
    const xlsxBytes = monthlyReportMod.generateMonthlyAttendanceXlsxBytes(summaries, 7, 2026);
    assert.ok(xlsxBytes instanceof Uint8Array && xlsxBytes.length > 1000);
    const elapsedMs = Math.round(performance.now() - t0);
    console.log(`[S2.3 Scale ${size} employees] aggregation + CSV + XLSX completed in ${elapsedMs}ms`);
  }
});

test(
  'Phase S2.3 Emulator Integration: >500 docs cursor pagination, identical-date tie-breaker, overlap leaves, cancellation & role/tenant isolation',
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
        `s23-${uid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      );
      apps.push(app);
      const auth = getAuth(app);
      connectAuthEmulator(auth, `http://${authHost}`, { disableWarnings: true });
      try {
        await adminAuth.createUser({ uid });
      } catch {
        // ignore
      }
      const token = await adminAuth.createCustomToken(uid, claims);
      await signInWithCustomToken(auth, token);
      const db = getFirestore(app);
      connectFirestoreEmulator(db, fsHost, Number(fsPortStr));
      return db;
    };

    const suffix = Date.now();
    const companyA = `S23_A_${suffix}`;
    const companyB = `S23_B_${suffix}`;

    try {
      await Promise.all([
        adminDb.doc(`companies/${companyA}/employees/ADM1`).set({
          companyId: companyA,
          employeeId: 'ADM1',
          authUid: `${companyA}_ADM1`,
          status: 'Active',
          role: 'admin',
          authVersion: 1,
        }),
        adminDb.doc(`companies/${companyA}/employees/M1`).set({
          companyId: companyA,
          employeeId: 'M1',
          authUid: `${companyA}_M1`,
          status: 'Active',
          role: 'manager',
          authVersion: 1,
        }),
        adminDb.doc(`companies/${companyA}/employees/E_TEAM`).set({
          companyId: companyA,
          employeeId: 'E_TEAM',
          authUid: `${companyA}_E_TEAM`,
          managerEmployeeId: 'M1',
          status: 'Active',
          role: 'employee',
          authVersion: 1,
        }),
        adminDb.doc(`companies/${companyA}/employees/E_OTHER`).set({
          companyId: companyA,
          employeeId: 'E_OTHER',
          authUid: `${companyA}_E_OTHER`,
          managerEmployeeId: null,
          status: 'Active',
          role: 'employee',
          authVersion: 1,
        }),
        adminDb.doc(`companies/${companyB}/employees/B1`).set({
          companyId: companyB,
          employeeId: 'B1',
          authUid: `${companyB}_B1`,
          status: 'Active',
          role: 'employee',
          authVersion: 1,
        }),
      ]);

      // Seed 550 attendance documents in August 2026 (>500 docs, many sharing identical date '2026-08-10' across page boundary!)
      // 300 assigned to M1 (E_TEAM), 250 unassigned (E_OTHER)
      const batchWrites = [];
      for (let i = 1; i <= 550; i++) {
        const isTeam = i <= 300;
        const empId = isTeam ? 'E_TEAM' : 'E_OTHER';
        const mgrId = isTeam ? 'M1' : null;
        // First 520 docs share the exact same date '2026-08-10' so the 500-doc cursor boundary splits identical dates!
        const date = i <= 520 ? '2026-08-10' : '2026-08-11';
        const docId = `ATT_${String(i).padStart(4, '0')}`;
        batchWrites.push({
          ref: adminDb.doc(`companies/${companyA}/attendance/${docId}`),
          data: {
            id: docId,
            companyId: companyA,
            employeeId: empId,
            managerEmployeeId: mgrId,
            date,
            checkInTime: '09:00',
            checkOutTime: '17:30',
            status: 'Present',
          },
        });
      }
      // Write in Firestore batches of 450
      for (let i = 0; i < batchWrites.length; i += 450) {
        const batch = adminDb.batch();
        batchWrites.slice(i, i + 450).forEach((w) => batch.set(w.ref, w.data));
        await batch.commit();
      }

      // Seed overlapping leaves + regularizations in August 2026
      await Promise.all([
        adminDb.doc(`companies/${companyA}/leave_requests/LV_BEFORE`).set({
          id: 'LV_BEFORE',
          companyId: companyA,
          employeeId: 'E_TEAM',
          managerEmployeeId: 'M1',
          fromDate: '2026-07-28',
          toDate: '2026-08-03',
          status: 'Approved',
        }),
        adminDb.doc(`companies/${companyA}/leave_requests/LV_AFTER`).set({
          id: 'LV_AFTER',
          companyId: companyA,
          employeeId: 'E_TEAM',
          managerEmployeeId: 'M1',
          fromDate: '2026-08-29',
          toDate: '2026-09-02',
          status: 'Approved',
        }),
        adminDb.doc(`companies/${companyA}/leave_requests/LV_OUTSIDE_AFTER`).set({
          id: 'LV_OUTSIDE_AFTER',
          companyId: companyA,
          employeeId: 'E_TEAM',
          managerEmployeeId: 'M1',
          fromDate: '2026-09-05',
          toDate: '2026-09-06',
          status: 'Approved',
        }),
        adminDb.doc(`companies/${companyA}/regularization_requests/REG_AUG`).set({
          id: 'REG_AUG',
          companyId: companyA,
          employeeId: 'E_TEAM',
          managerEmployeeId: 'M1',
          date: '2026-08-12',
          status: 'Approved',
        }),
      ]);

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
      const empDb = await createClientDb(`${companyA}_E_TEAM`, {
        companyId: companyA,
        employeeId: 'E_TEAM',
        role: 'employee',
        authVersion: 1,
      });
      const compBDb = await createClientDb(`${companyB}_B1`, {
        companyId: companyB,
        employeeId: 'B1',
        role: 'employee',
        authVersion: 1,
      });

      // 1. Admin >500 docs pagination with default pageSize=500 -> 2 pages (500 + 50), 0 duplicates, 0 missing
      let admStats = null;
      const tStart = performance.now();
      const admRecords = await dbService.getAttendanceRecords(
        { companyId: companyA, role: 'admin', employeeId: 'ADM1' },
        {
          startDate: '2026-08-01',
          endDate: '2026-08-31',
          throwOnError: true,
          dbOverride: admDb,
          onStats: (s) => {
            admStats = s;
          },
        }
      );
      const admDurationMs = Math.round(performance.now() - tStart);
      assert.equal(admStats.pagesFetched, 2);
      assert.equal(admStats.totalDocsFetched, 550);
      assert.equal(admRecords.length, 550);
      assert.equal(new Set(admRecords.map((r) => r.id)).size, 550);
      console.log(`[S2.3 Emulator >500 Admin] 550 docs, 2 pages in ${admDurationMs}ms`);

      // 2. Manager team-scoped pagination -> receives strictly 300 team docs, 0 unassigned docs
      const mgrRecords = await dbService.getAttendanceRecords(
        { companyId: companyA, role: 'manager', employeeId: 'M1' },
        {
          startDate: '2026-08-01',
          endDate: '2026-08-31',
          pageSize: 120,
          throwOnError: true,
          dbOverride: mgrDb,
        }
      );
      assert.equal(mgrRecords.length, 300);
      assert.equal(mgrRecords.some((r) => r.employeeId === 'E_OTHER'), false);

      // 3. Employee self-scoped pagination -> receives strictly 300 self docs
      const empRecords = await dbService.getAttendanceRecords(
        { companyId: companyA, role: 'employee', employeeId: 'E_TEAM' },
        {
          startDate: '2026-08-01',
          endDate: '2026-08-31',
          pageSize: 120,
          throwOnError: true,
          dbOverride: empDb,
        }
      );
      assert.equal(empRecords.length, 300);

      // 4. Empty historical range -> 1 empty page, returns []
      let emptyStats = null;
      const emptyRecords = await dbService.getAttendanceRecords(
        { companyId: companyA, role: 'admin', employeeId: 'ADM1' },
        {
          startDate: '2024-01-01',
          endDate: '2024-01-31',
          throwOnError: true,
          dbOverride: admDb,
          onStats: (s) => {
            emptyStats = s;
          },
        }
      );
      assert.equal(emptyRecords.length, 0);
      assert.equal(emptyStats.pagesFetched, 1);

      // 5. Overlap-safe paginated leave retrieval (pageSize: 1) & regularization retrieval
      const augLeaves = await dbService.getLeaveRequests(
        { companyId: companyA, role: 'manager', employeeId: 'M1' },
        { startDate: '2026-08-01', endDate: '2026-08-31', pageSize: 1, throwOnError: true, dbOverride: mgrDb }
      );
      assert.deepEqual(
        augLeaves.map((l) => l.id).sort(),
        ['LV_AFTER', 'LV_BEFORE']
      );
      const augRegs = await dbService.getRegularizationRequests(
        { companyId: companyA, role: 'manager', employeeId: 'M1' },
        { startDate: '2026-08-01', endDate: '2026-08-31', pageSize: 1, throwOnError: true, dbOverride: mgrDb }
      );
      assert.deepEqual(
        augRegs.map((r) => r.id),
        ['REG_AUG']
      );

      // 6. Cancellation mid-pagination aborts immediately
      const abortCtrl = new AbortController();
      abortCtrl.abort();
      await assert.rejects(
        () =>
          dbService.getAttendanceRecords(
            { companyId: companyA, role: 'admin', employeeId: 'ADM1' },
            {
              startDate: '2026-08-01',
              endDate: '2026-08-31',
              throwOnError: true,
              dbOverride: admDb,
              signal: abortCtrl.signal,
            }
          ),
        (err) => err?.name === 'AbortError'
      );

      // 7. Cross-company rejection by firestore.rules
      await assert.rejects(() =>
        dbService.getAttendanceRecords(
          { companyId: companyA, role: 'employee', employeeId: 'E_TEAM' },
          {
            startDate: '2026-08-01',
            endDate: '2026-08-31',
            throwOnError: true,
            dbOverride: compBDb,
          }
        )
      );

      // 8. Hook helper safety check
      assert.equal(
        historicalHookMod.shouldBlockHistoricalReportOutput({
          isLoadingHistorical: true,
          historicalError: null,
          isHistoricalDataReady: false,
        }),
        true
      );
    } finally {
      await Promise.allSettled(apps.map((a) => deleteApp(a)));
    }
  }
);
