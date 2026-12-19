import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const jiti = require('jiti')(import.meta.url);

const queryHelpers = jiti('../src/utils/queryHelpers.ts');
const dbServiceMod = jiti('../src/services/dbService.ts');
const monthlyReportMod = jiti('../src/utils/monthlyAttendanceReport.ts');
const historicalHookMod = jiti('../src/utils/useHistoricalReportData.ts');

const dbService = dbServiceMod.dbService;
const hasEmulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST);

test('Phase S2.2 Unit 1: getRollingStartDate uses company timezone and avoids UTC/IST drift', () => {
  // 2026-12-01T02:30:00Z is 2026-12-01 in Asia/Dubai (+04:00) and 2026-11-30 in America/New_York (-05:00)
  const utcBoundary = new Date('2026-12-01T02:30:00Z');
  const dubaiStart = queryHelpers.getRollingStartDate('Asia/Dubai', 62, utcBoundary);
  const nyStart = queryHelpers.getRollingStartDate('America/New_York', 62, utcBoundary);

  assert.equal(dubaiStart, '2026-09-30'); // 2026-12-01 minus 62 days
  assert.equal(nyStart, '2026-09-29'); // 2026-11-30 minus 62 days
});

test('Phase S2.2 Unit 2: mergeQueryBucketsById deduplicates, isolates companyId, and updates deterministically', () => {
  const merged = queryHelpers.mergeQueryBucketsById(
    {
      recent: [
        { id: 'L1', companyId: 'COMP_A', appliedDate: '2026-12-05', status: 'Pending' },
        { id: 'L2', companyId: 'COMP_A', appliedDate: '2026-12-02', status: 'Approved' },
        { id: 'LEAK', companyId: 'COMP_B', appliedDate: '2026-12-06', status: 'Pending' },
      ],
      pending: [
        { id: 'L1', companyId: 'COMP_A', appliedDate: '2026-12-05', status: 'Pending' }, // duplicate across buckets
        { id: 'L_OLD', companyId: 'COMP_A', appliedDate: '2026-05-01', status: 'Pending' },
      ],
    },
    {
      companyId: 'COMP_A',
      sortFn: (a, b) => String(b.appliedDate).localeCompare(String(a.appliedDate)),
    }
  );

  assert.equal(merged.length, 3);
  assert.deepEqual(
    merged.map((x) => x.id),
    ['L1', 'L2', 'L_OLD']
  );
  assert.equal(
    merged.some((x) => x.companyId === 'COMP_B'),
    false
  );
});

test('Phase S2.2 Unit 3: Duplicate bootstrap getDocs() calls removed from AttendanceContext and ClaimsContext', () => {
  const attCtxSrc = fs.readFileSync('src/context/AttendanceContext.tsx', 'utf8');
  const claimsCtxSrc = fs.readFileSync('src/context/ClaimsContext.tsx', 'utf8');

  // AttendanceContext loadInitial must NOT call getEmployees/getAttendanceRecords/getLeaveRequests/getRegularizationRequests
  const loadInitialMatch = attCtxSrc.match(/const loadInitial = async \(\) => \{([\s\S]*?)\n    \};/);
  assert.ok(loadInitialMatch, 'loadInitial block must exist');
  const loadInitialBody = loadInitialMatch[1];
  assert.equal(loadInitialBody.includes('getEmployees('), false);
  assert.equal(loadInitialBody.includes('getAttendanceRecords('), false);
  assert.equal(loadInitialBody.includes('getLeaveRequests('), false);
  assert.equal(loadInitialBody.includes('getRegularizationRequests('), false);
  assert.ok(attCtxSrc.includes('getRollingStartDate('));

  // ClaimsContext useEffects must NOT run void loadAll() or Promise.all([getClaimsSettings, getClaims, ...]) alongside listeners
  const claimsEffectsSection = claimsCtxSrc.slice(claimsCtxSrc.indexOf('useEffect(() => {'));
  assert.equal(claimsEffectsSection.includes('void loadAll()'), false);
  assert.equal(claimsEffectsSection.includes('claimsDbService.getClaims('), false);
  assert.equal(claimsEffectsSection.includes('claimsDbService.getAdvances('), false);
});

test('Phase S2.2 Unit 4: Historical calculation compatibility preserved for months older than 62 days', () => {
  const employees = [
    {
      id: 'E1',
      employeeId: 'E1',
      name: 'Historical User',
      role: 'employee',
      department: 'Engineering',
      joiningDate: '2025-01-01',
      status: 'Active',
    },
  ];
  const historicalRecords = [
    {
      id: 'E1_2025-06-10',
      companyId: 'COMP_A',
      employeeId: 'E1',
      date: '2025-06-10',
      checkInTime: '09:00',
      checkOutTime: '17:45',
      status: 'Present',
    },
  ];
  const summaries = monthlyReportMod.calculateAllEmployeesMonthlyAttendance({
    employees,
    leaves: [],
    regularizations: [],
    historicalRecords,
    year: 2025,
    month: 5, // June 2025 (> 1 year old)
    systemDate: new Date('2026-12-16T00:00:00Z'),
    calendarPolicy: {
      shiftStart: '09:00',
      shiftEnd: '17:30',
      gracePeriodMinutes: 10,
      absenceProcessingDelayMinutes: 30,
      attendanceGoLiveDate: '2025-01-01',
      attendanceCycleStartDay: 1,
      timezone: 'Asia/Kolkata',
      weeklyOffDays: [0],
      holidays: [],
      policyVersions: [],
    },
  });

  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].daysPresent, 1);
});

test('Phase S2.2 Unit 5: Historical fallback never leaks 62-day cache and blocks summaries/exports on loading, error, or month switch', () => {
  const operationalAttendance = [
    { id: 'OP1', companyId: 'COMP_A', employeeId: 'E1', date: '2026-12-01', status: 'Present' },
  ];
  const operationalLeaves = [
    { id: 'OPL1', companyId: 'COMP_A', employeeId: 'E1', fromDate: '2026-12-02', toDate: '2026-12-02', status: 'Approved' },
  ];
  const operationalRegularizations = [
    { id: 'OPR1', companyId: 'COMP_A', employeeId: 'E1', date: '2026-12-03', status: 'Pending' },
  ];

  const augKey = 'COMP_A:admin:ADM1:2026-08-01:2026-08-31';
  const julKey = 'COMP_A:admin:ADM1:2026-07-01:2026-07-31';

  // 1. Historical fetch in progress (fetchedState = null) -> MUST return empty arrays & block exports
  const loadingDataset = historicalHookMod.selectHistoricalReportDataset({
    requiresHistoricalFetch: true,
    rangeKey: augKey,
    fetchedState: null,
    operationalAttendance,
    operationalLeaves,
    operationalRegularizations,
    companyId: 'COMP_A',
  });
  assert.equal(loadingDataset.isHistoricalDataReady, false);
  assert.deepEqual(loadingDataset.attendanceRecords, []);
  assert.deepEqual(loadingDataset.leaveRequests, []);
  assert.deepEqual(loadingDataset.regularizationRequests, []);
  assert.equal(
    historicalHookMod.shouldBlockHistoricalReportOutput({
      isLoadingHistorical: true,
      historicalError: null,
      isHistoricalDataReady: loadingDataset.isHistoricalDataReady,
    }),
    true
  );

  // 2. Historical fetch failure -> empty arrays & block exports
  assert.equal(
    historicalHookMod.shouldBlockHistoricalReportOutput({
      isLoadingHistorical: false,
      historicalError: 'Firestore permission denied',
      isHistoricalDataReady: loadingDataset.isHistoricalDataReady,
    }),
    true
  );

  // 3. Switching months while July fetch is outstanding (fetchedState still holds August) -> MUST NOT expose August stale data
  const augFetched = {
    key: augKey,
    attendance: [{ id: 'AUG1', companyId: 'COMP_A', employeeId: 'E1', date: '2026-08-10', status: 'Present' }],
    leaves: [],
    regularizations: [],
  };
  const switchedToJuly = historicalHookMod.selectHistoricalReportDataset({
    requiresHistoricalFetch: true,
    rangeKey: julKey,
    fetchedState: augFetched,
    operationalAttendance,
    operationalLeaves,
    operationalRegularizations,
    companyId: 'COMP_A',
  });
  assert.equal(switchedToJuly.isHistoricalDataReady, false);
  assert.deepEqual(switchedToJuly.attendanceRecords, []);

  // 4. Successful fetch matching rangeKey -> complete merged dataset & unblocked exports
  const readyDataset = historicalHookMod.selectHistoricalReportDataset({
    requiresHistoricalFetch: true,
    rangeKey: augKey,
    fetchedState: augFetched,
    operationalAttendance,
    operationalLeaves,
    operationalRegularizations,
    companyId: 'COMP_A',
  });
  assert.equal(readyDataset.isHistoricalDataReady, true);
  assert.ok(readyDataset.attendanceRecords.some((r) => r.id === 'AUG1'));
  assert.equal(
    historicalHookMod.shouldBlockHistoricalReportOutput({
      isLoadingHistorical: false,
      historicalError: null,
      isHistoricalDataReady: readyDataset.isHistoricalDataReady,
    }),
    false
  );
});

test(
  'Phase S2.2 Emulator Integration: bounded attendance, overlap-safe leaves, age-independent Pending, status transitions, cleanup & tenant isolation',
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
        `s22-${uid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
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
    const companyA = `S22_A_${suffix}`;
    const companyB = `S22_B_${suffix}`;
    const rollingStartDate = '2026-10-15';

    const unsubs = [];
    try {
      // Seed company A directory: Admin, Manager M1, Assigned Emp E1, Unassigned Emp E2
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
        adminDb.doc(`companies/${companyA}/employees/E1`).set({
          companyId: companyA,
          employeeId: 'E1',
          authUid: `${companyA}_E1`,
          managerEmployeeId: 'M1',
          status: 'Active',
          role: 'employee',
          authVersion: 1,
        }),
        adminDb.doc(`companies/${companyA}/employees/E2`).set({
          companyId: companyA,
          employeeId: 'E2',
          authUid: `${companyA}_E2`,
          managerEmployeeId: null,
          status: 'Active',
          role: 'employee',
          authVersion: 1,
        }),
        adminDb.doc(`companies/${companyB}/employees/B_EMP1`).set({
          companyId: companyB,
          employeeId: 'B_EMP1',
          authUid: `${companyB}_B_EMP1`,
          status: 'Active',
          role: 'employee',
          authVersion: 1,
        }),
      ]);

      // Seed Attendance: 1 inside boundary (2026-10-15), 1 outside (2026-10-14), 1 E2 recent, 1 company B
      await Promise.all([
        adminDb.doc(`companies/${companyA}/attendance/E1_2026-10-15`).set({
          id: 'E1_2026-10-15',
          companyId: companyA,
          employeeId: 'E1',
          managerEmployeeId: 'M1',
          date: '2026-10-15',
          status: 'Present',
        }),
        adminDb.doc(`companies/${companyA}/attendance/E1_2026-10-14`).set({
          id: 'E1_2026-10-14',
          companyId: companyA,
          employeeId: 'E1',
          managerEmployeeId: 'M1',
          date: '2026-10-14',
          status: 'Present',
        }),
        adminDb.doc(`companies/${companyA}/attendance/E2_2026-12-01`).set({
          id: 'E2_2026-12-01',
          companyId: companyA,
          employeeId: 'E2',
          managerEmployeeId: null,
          date: '2026-12-01',
          status: 'Present',
        }),
        adminDb.doc(`companies/${companyB}/attendance/B_2026-12-01`).set({
          id: 'B_2026-12-01',
          companyId: companyB,
          employeeId: 'B_EMP1',
          date: '2026-12-01',
          status: 'Present',
        }),
      ]);

      // Seed Leaves:
      // 1. Overlapping leave (started 2026-10-10, ended 2026-10-20) -> MUST be included!
      // 2. Old Approved leave (ended 2026-09-30) -> MUST be excluded from operational window!
      // 3. Old Pending leave (ended 2026-05-10, status Pending) -> MUST be included!
      // 4. In-window Pending leave (2026-11-01..2026-11-02, matches both queries) -> MUST appear ONCE!
      await Promise.all([
        adminDb.doc(`companies/${companyA}/leave_requests/LV_OVERLAP`).set({
          id: 'LV_OVERLAP',
          companyId: companyA,
          employeeId: 'E1',
          managerEmployeeId: 'M1',
          fromDate: '2026-10-10',
          toDate: '2026-10-20',
          appliedDate: '2026-10-08',
          status: 'Approved',
        }),
        adminDb.doc(`companies/${companyA}/leave_requests/LV_OLD_APPROVED`).set({
          id: 'LV_OLD_APPROVED',
          companyId: companyA,
          employeeId: 'E1',
          managerEmployeeId: 'M1',
          fromDate: '2026-09-28',
          toDate: '2026-09-30',
          appliedDate: '2026-09-25',
          status: 'Approved',
        }),
        adminDb.doc(`companies/${companyA}/leave_requests/LV_OLD_PENDING`).set({
          id: 'LV_OLD_PENDING',
          companyId: companyA,
          employeeId: 'E1',
          managerEmployeeId: 'M1',
          fromDate: '2026-05-08',
          toDate: '2026-05-10',
          appliedDate: '2026-05-05',
          status: 'Pending',
        }),
        adminDb.doc(`companies/${companyA}/leave_requests/LV_BOTH_PENDING`).set({
          id: 'LV_BOTH_PENDING',
          companyId: companyA,
          employeeId: 'E1',
          managerEmployeeId: 'M1',
          fromDate: '2026-11-01',
          toDate: '2026-11-02',
          appliedDate: '2026-10-29',
          status: 'Pending',
        }),
      ]);

      // Seed Regularizations: old Approved (excluded), old Pending (included), recent Approved (included)
      await Promise.all([
        adminDb.doc(`companies/${companyA}/regularization_requests/REG_OLD_APPROVED`).set({
          id: 'REG_OLD_APPROVED',
          companyId: companyA,
          employeeId: 'E1',
          managerEmployeeId: 'M1',
          date: '2026-08-01',
          appliedDate: '2026-08-02',
          status: 'Approved',
        }),
        adminDb.doc(`companies/${companyA}/regularization_requests/REG_OLD_PENDING`).set({
          id: 'REG_OLD_PENDING',
          companyId: companyA,
          employeeId: 'E1',
          managerEmployeeId: 'M1',
          date: '2026-07-01',
          appliedDate: '2026-07-02',
          status: 'Pending',
        }),
        adminDb.doc(`companies/${companyA}/regularization_requests/REG_RECENT`).set({
          id: 'REG_RECENT',
          companyId: companyA,
          employeeId: 'E1',
          managerEmployeeId: 'M1',
          date: '2026-11-10',
          appliedDate: '2026-11-11',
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
      const empDb = await createClientDb(`${companyA}_E1`, {
        companyId: companyA,
        employeeId: 'E1',
        role: 'employee',
        authVersion: 1,
      });
      const compBDb = await createClientDb(`${companyB}_B_EMP1`, {
        companyId: companyB,
        employeeId: 'B_EMP1',
        role: 'employee',
        authVersion: 1,
      });

      // Helper to await listener settling
      const collectLatest = (subscribeFn, scope, dbClient, opts = {}) =>
        new Promise((resolve, reject) => {
          let latest = [];
          let timer = null;
          const u = subscribeFn(
            scope,
            (items) => {
              latest = items;
              clearTimeout(timer);
              timer = setTimeout(() => resolve({ items: latest, unsub: u }), 150);
            },
            {
              rollingStartDate,
              dbOverride: dbClient,
              onError: reject,
              ...opts,
            }
          );
          unsubs.push(u);
        });

      // 1. Admin bounded attendance: includes E1_2026-10-15 + E2_2026-12-01, excludes E1_2026-10-14 & Company B
      const admAtt = await collectLatest(
        dbService.subscribeToAttendance,
        { companyId: companyA, role: 'admin', employeeId: 'ADM1' },
        admDb
      );
      assert.deepEqual(
        admAtt.items.map((x) => x.id).sort(),
        ['E1_2026-10-15', 'E2_2026-12-01']
      );

      // 2. Manager bounded attendance: includes assigned E1_2026-10-15 only (excludes unassigned E2 and old E1_2026-10-14)
      const mgrAtt = await collectLatest(
        dbService.subscribeToAttendance,
        { companyId: companyA, role: 'manager', employeeId: 'M1' },
        mgrDb
      );
      assert.deepEqual(
        mgrAtt.items.map((x) => x.id),
        ['E1_2026-10-15']
      );

      // 3. Employee leave subscription: overlap + old Pending + deduplicated in-window Pending, NO old Approved
      let latestLeaves = [];
      let leaveSettleTimer = null;
      await new Promise((resolve, reject) => {
        const u = dbService.subscribeToLeaveRequests(
          { companyId: companyA, role: 'employee', employeeId: 'E1' },
          (items) => {
            latestLeaves = items;
            clearTimeout(leaveSettleTimer);
            leaveSettleTimer = setTimeout(resolve, 180);
          },
          { rollingStartDate, dbOverride: empDb, onError: reject }
        );
        unsubs.push(u);
      });
      assert.deepEqual(
        latestLeaves.map((x) => x.id).sort(),
        ['LV_BOTH_PENDING', 'LV_OLD_PENDING', 'LV_OVERLAP']
      );

      // 4. Status transition: approve LV_OLD_PENDING (leaves queue) & approve LV_BOTH_PENDING (stays in-place!)
      await Promise.all([
        adminDb.doc(`companies/${companyA}/leave_requests/LV_OLD_PENDING`).update({ status: 'Approved' }),
        adminDb.doc(`companies/${companyA}/leave_requests/LV_BOTH_PENDING`).update({ status: 'Approved' }),
      ]);
      await new Promise((r) => setTimeout(r, 250));
      assert.deepEqual(
        latestLeaves.map((x) => x.id).sort(),
        ['LV_BOTH_PENDING', 'LV_OVERLAP']
      );
      assert.equal(
        latestLeaves.find((x) => x.id === 'LV_BOTH_PENDING')?.status,
        'Approved'
      );

      // 5. Manager regularizations: old Pending + recent, NO old Approved
      const mgrReg = await collectLatest(
        dbService.subscribeToRegularizations,
        { companyId: companyA, role: 'manager', employeeId: 'M1' },
        mgrDb
      );
      assert.deepEqual(
        mgrReg.items.map((x) => x.id).sort(),
        ['REG_OLD_PENDING', 'REG_RECENT']
      );

      // 6. Logout / unsubscribe stops any further callbacks
      let callbackAfterUnsub = 0;
      const uTemp = dbService.subscribeToAttendance(
        { companyId: companyA, role: 'employee', employeeId: 'E1' },
        () => {
          callbackAfterUnsub += 1;
        },
        { rollingStartDate, dbOverride: empDb }
      );
      await new Promise((r) => setTimeout(r, 150));
      const countBeforeUnsub = callbackAfterUnsub;
      uTemp();
      await adminDb.doc(`companies/${companyA}/attendance/E1_2026-12-05`).set({
        id: 'E1_2026-12-05',
        companyId: companyA,
        employeeId: 'E1',
        managerEmployeeId: 'M1',
        date: '2026-12-05',
        status: 'Present',
      });
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(callbackAfterUnsub, countBeforeUnsub);

      // 7. Cross-company listener triggers explicit onError (firestore.rules tenant isolation)
      const listenerError = await new Promise((resolve) => {
        const uErr = dbService.subscribeToAttendance(
          { companyId: companyA, role: 'employee', employeeId: 'E1' },
          () => {},
          {
            rollingStartDate,
            dbOverride: compBDb,
            onError: (err) => {
              uErr();
              resolve(err);
            },
          }
        );
        unsubs.push(uErr);
      });
      assert.ok(listenerError instanceof Error);

      // 8. Historical report loader compatibility (>62 days): Admin & Manager cycle=26 reports + exports
      await Promise.all([
        adminDb.doc(`companies/${companyA}/attendance/E1_2026-07-27`).set({
          id: 'E1_2026-07-27',
          companyId: companyA,
          employeeId: 'E1',
          managerEmployeeId: 'M1',
          date: '2026-07-27',
          checkInTime: '09:00',
          checkOutTime: '17:45',
          status: 'Present',
        }),
        adminDb.doc(`companies/${companyA}/attendance/E2_2026-07-28`).set({
          id: 'E2_2026-07-28',
          companyId: companyA,
          employeeId: 'E2',
          managerEmployeeId: null,
          date: '2026-07-28',
          checkInTime: '09:00',
          checkOutTime: '17:45',
          status: 'Present',
        }),
        adminDb.doc(`companies/${companyA}/leave_requests/LV_AUG_CL`).set({
          id: 'LV_AUG_CL',
          companyId: companyA,
          employeeId: 'E1',
          managerEmployeeId: 'M1',
          leaveType: 'CL',
          fromDate: '2026-08-03',
          toDate: '2026-08-04',
          days: 2,
          appliedDate: '2026-08-01',
          status: 'Approved',
        }),
      ]);

      const histRange = { startDate: '2026-07-26', endDate: '2026-08-25', throwOnError: true };
      const adminScope = { companyId: companyA, role: 'admin', employeeId: 'ADM1' };
      const mgrScope = { companyId: companyA, role: 'manager', employeeId: 'M1' };

      const [admHistAtt, admHistLeaves, admHistRegs, mgrHistAtt, mgrHistLeaves, mgrHistRegs] =
        await Promise.all([
          dbService.getAttendanceRecords(adminScope, { ...histRange, dbOverride: admDb }),
          dbService.getLeaveRequests(adminScope, { ...histRange, dbOverride: admDb }),
          dbService.getRegularizationRequests(adminScope, { ...histRange, dbOverride: admDb }),
          dbService.getAttendanceRecords(mgrScope, { ...histRange, dbOverride: mgrDb }),
          dbService.getLeaveRequests(mgrScope, { ...histRange, dbOverride: mgrDb }),
          dbService.getRegularizationRequests(mgrScope, { ...histRange, dbOverride: mgrDb }),
        ]);

      assert.ok(admHistAtt.some((r) => r.id === 'E1_2026-07-27'));
      assert.ok(admHistAtt.some((r) => r.id === 'E2_2026-07-28'));
      assert.ok(mgrHistAtt.some((r) => r.id === 'E1_2026-07-27'));
      assert.equal(mgrHistAtt.some((r) => r.id === 'E2_2026-07-28'), false);
      assert.ok(admHistRegs.some((r) => r.id === 'REG_OLD_APPROVED'));
      assert.ok(mgrHistRegs.some((r) => r.id === 'REG_OLD_APPROVED'));
      assert.ok(admHistLeaves.some((l) => l.id === 'LV_AUG_CL'));
      assert.ok(mgrHistLeaves.some((l) => l.id === 'LV_AUG_CL'));

      const dirEmployees = [
        {
          id: 'E1',
          employeeId: 'E1',
          name: 'Assigned Emp',
          fullName: 'Assigned Emp',
          role: 'employee',
          managerEmployeeId: 'M1',
          department: 'Ops',
          designation: 'Tech',
          joiningDate: '2025-01-01',
          status: 'Active',
        },
        {
          id: 'E2',
          employeeId: 'E2',
          name: 'Unassigned Emp',
          fullName: 'Unassigned Emp',
          role: 'employee',
          managerEmployeeId: null,
          department: 'Ops',
          designation: 'Tech',
          joiningDate: '2025-01-01',
          status: 'Active',
        },
      ];
      const cyclePolicy = {
        shiftStart: '09:00',
        shiftEnd: '17:30',
        gracePeriodMinutes: 10,
        absenceProcessingDelayMinutes: 30,
        attendanceGoLiveDate: '2025-01-01',
        attendanceCycleStartDay: 26,
        timezone: 'Asia/Kolkata',
        weeklyOffDays: [0],
        holidays: [],
        policyVersions: [],
      };

      const admSummaries = monthlyReportMod.calculateAllEmployeesMonthlyAttendance({
        employees: dirEmployees,
        leaves: admHistLeaves,
        regularizations: admHistRegs,
        historicalRecords: admHistAtt,
        year: 2026,
        month: 7, // August 2026 (cycle 2026-07-26..2026-08-25)
        systemDate: new Date('2026-12-16T00:00:00Z'),
        calendarPolicy: cyclePolicy,
      });
      const e1Summary = admSummaries.find((s) => s.employeeId === 'E1');
      const e2Summary = admSummaries.find((s) => s.employeeId === 'E2');
      assert.ok(e1Summary);
      assert.ok(e2Summary);
      assert.equal(e1Summary.periodStartDate, '2026-07-26');
      assert.equal(e1Summary.periodEndDate, '2026-08-25');
      assert.equal(e1Summary.daysPresent, 2); // E1_2026-07-27 Present + REG_OLD_APPROVED on 2026-08-01
      assert.equal(e1Summary.approvedPaidLeaveDays, 2); // LV_AUG_CL
      assert.equal(e1Summary.approvedRegularizations, 1);
      assert.equal(e2Summary.daysPresent, 1);

      const csvOut = monthlyReportMod.generateMonthlyAttendanceCSV(admSummaries, 7, 2026);
      assert.ok(csvOut.includes('E1') && csvOut.includes('Assigned Emp'));
      const xlsxBytes = monthlyReportMod.generateMonthlyAttendanceXlsxBytes(admSummaries, 7, 2026);
      assert.ok(xlsxBytes instanceof Uint8Array && xlsxBytes.length > 200);

      // Verify both report pages wire useHistoricalReportData
      const reportsSrc = fs.readFileSync('src/pages/ReportsPage.tsx', 'utf8');
      const monthlySrc = fs.readFileSync('src/pages/MonthlyAttendanceReportPage.tsx', 'utf8');
      assert.ok(reportsSrc.includes('useHistoricalReportData('));
      assert.ok(monthlySrc.includes('useHistoricalReportData('));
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
