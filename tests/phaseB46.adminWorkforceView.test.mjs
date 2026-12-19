import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const jiti = require('jiti')(import.meta.url);

const dbServiceMod = jiti('../src/services/dbService.ts');
const calendarMod = jiti('../src/utils/employeeCalendarData.ts');
const managerScopeMod = jiti('../src/utils/managerScope.ts');

const hasEmulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST);

function parseHostPort(raw, defaultHost, defaultPort) {
  if (!raw) return { host: defaultHost, port: defaultPort };
  const [host, port] = raw.split(':');
  return { host: host || defaultHost, port: Number(port || defaultPort) };
}

test('Admin Workforce View reuses shared EmployeeMonthlyCalendarView with full detail tabs', () => {
  const calendarViewSrc = fs.readFileSync(
    path.resolve('src/components/attendance/EmployeeMonthlyCalendarView.tsx'),
    'utf8'
  );
  const empMgmtSrc = fs.readFileSync(path.resolve('src/pages/EmployeeManagementPage.tsx'), 'utf8');
  const adminDashSrc = fs.readFileSync(path.resolve('src/pages/AdminDashboardPage.tsx'), 'utf8');

  assert.ok(calendarViewSrc.includes('.getAttendanceRecords('));
  assert.ok(calendarViewSrc.includes('computeEmployeeMonthCalendar'));
  assert.ok(calendarViewSrc.includes('getEmployeeLeaveBalances'));
  assert.ok(calendarViewSrc.includes('loadHistoricalCompOffData'));
  assert.ok(calendarViewSrc.includes('EmployeeLocationModal'));
  assert.ok(calendarViewSrc.includes('Attendance & Punches'));
  assert.ok(calendarViewSrc.includes('Profile & Employment'));
  assert.ok(calendarViewSrc.includes('Leave & Regularization'));
  assert.ok(calendarViewSrc.includes('Comp-Off Ledger'));

  assert.ok(empMgmtSrc.includes("from '../components/attendance/EmployeeMonthlyCalendarView'"));
  assert.ok(empMgmtSrc.includes('<EmployeeMonthlyCalendarView'));
  assert.ok(empMgmtSrc.includes('onClick={() => setSelectedWorkforceEmployee(emp)}'));
  assert.ok(empMgmtSrc.includes('View Details'));
  assert.ok(empMgmtSrc.includes('Attendance &amp; Leave'));
  assert.ok(empMgmtSrc.includes('e.stopPropagation()'));
  assert.ok(adminDashSrc.includes("from '../components/attendance/EmployeeMonthlyCalendarView'"));
  assert.ok(adminDashSrc.includes('<EmployeeMonthlyCalendarView'));
});

test('Manager scope isolation vs Admin full company visibility and >62-day monthly calendar calculation', () => {
  const employees = [
    {
      id: '1',
      employeeId: 'EMP101',
      fullName: 'Subordinate One',
      department: 'Engineering',
      designation: 'Engineer',
      joiningDate: '2025-01-01',
      status: 'Active',
      manager: 'Manager A',
      managerEmployeeId: 'MGR01',
      email: 'sub1@example.com',
      phone: '9999999901',
      avatarUrl: '',
    },
    {
      id: '2',
      employeeId: 'EMP102',
      fullName: 'Other Team Employee',
      department: 'Sales',
      designation: 'Executive',
      joiningDate: '2025-01-01',
      status: 'Active',
      manager: 'Manager B',
      managerEmployeeId: 'MGR02',
      email: 'emp2@example.com',
      phone: '9999999902',
      avatarUrl: '',
    },
  ];

  // Manager scope sees only assigned subordinates
  const mgrVisible = managerScopeMod.getAssignedEmployeesForManager(employees, 'MGR01', 'Manager A');
  assert.equal(mgrVisible.length, 1);
  assert.equal(mgrVisible[0].employeeId, 'EMP101');

  // Historical month (>62 days ago) calculation for EMP102 (visible to Admin)
  const attendance = [
    {
      id: 'ATT_EMP102_2025-03-03',
      companyId: 'COMP_A',
      employeeId: 'EMP102',
      employeeName: 'Other Team Employee',
      date: '2025-03-03',
      status: 'Present',
      checkIn: '09:05 AM',
      checkOut: '05:45 PM',
      workingMinutes: 520,
      location: 'Office HQ',
    },
    {
      id: 'ATT_EMP102_2025-03-04',
      companyId: 'COMP_A',
      employeeId: 'EMP102',
      employeeName: 'Other Team Employee',
      date: '2025-03-04',
      status: 'Absent',
    },
  ];
  const leaves = [
    {
      id: 'LV_1',
      companyId: 'COMP_A',
      employeeId: 'EMP102',
      employeeName: 'Other Team Employee',
      leaveType: 'Casual Leave',
      fromDate: '2025-03-05',
      toDate: '2025-03-05',
      days: 1,
      status: 'Approved',
      reason: 'Personal',
    },
  ];

  const summary = calendarMod.computeEmployeeMonthCalendar(
    employees[1],
    2025,
    2, // March 2025 (0-indexed)
    attendance,
    leaves,
    [],
    new Date('2026-12-18T12:00:00+05:30')
  );

  assert.equal(summary.presentDays, 1);
  const mar3 = summary.cells.find((c) => c.dateStr === '2025-03-03');
  assert.ok(mar3);
  assert.equal(mar3.status, 'Present');
  assert.equal(mar3.checkIn, '09:05 AM');
  assert.equal(mar3.checkOut, '05:45 PM');

  const mar5 = summary.cells.find((c) => c.dateStr === '2025-03-05');
  assert.ok(mar5);
  assert.equal(mar5.status, 'Leave');
});

test(
  'Emulator: Company Admin fetches single-employee historical monthly attendance; cross-tenant read denied',
  { skip: !hasEmulator },
  async () => {
    const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'attendancemsir';
    const { host: fsHost, port: fsPort } = parseHostPort(process.env.FIRESTORE_EMULATOR_HOST, '127.0.0.1', 8080);
    const { host: authHost, port: authPort } = parseHostPort(process.env.FIREBASE_AUTH_EMULATOR_HOST, '127.0.0.1', 9099);

    const { getAdminAuth, getAdminDb } = jiti('../api/_lib/firebaseAdmin.ts');
    const adminDb = getAdminDb();
    const adminAuth = getAdminAuth();
    const { initializeApp, deleteApp } = jiti('firebase/app');
    const { getAuth, connectAuthEmulator, signInWithCustomToken } = jiti('firebase/auth');
    const { getFirestore, connectFirestoreEmulator, collection, query, where, getDocs } = jiti('firebase/firestore');

    const suffix = `B46_${Date.now()}`;
    const compA = `COMP_A_${suffix}`;
    const compB = `COMP_B_${suffix}`;
    const uidAdmA = `uid_adm_a_${suffix}`;
    const apps = [];

    try {
      await adminDb.doc(`companies/${compA}`).set({
        companyId: compA,
        companyName: 'B46 Alpha',
        status: 'Active',
      });
      await adminDb.doc(`companies/${compA}/employees/ADMIN01`).set({
        companyId: compA,
        employeeId: 'ADMIN01',
        fullName: 'Alpha Admin',
        status: 'Active',
        role: 'admin',
        isAdmin: true,
        authUid: uidAdmA,
      });
      await adminDb.doc(`companies/${compB}`).set({
        companyId: compB,
        companyName: 'B46 Beta',
        status: 'Active',
      });

      // Historical attendance > 62 days old for EMP_A1 in compA and EMP_B1 in compB
      await adminDb.doc(`companies/${compA}/attendance/ATT_EMP_A1_2025-02-10`).set({
        companyId: compA,
        employeeId: 'EMP_A1',
        employeeName: 'Alpha One',
        date: '2025-02-10',
        status: 'Present',
        checkIn: '09:00 AM',
        checkOut: '05:30 PM',
        workingMinutes: 510,
      });
      await adminDb.doc(`companies/${compA}/attendance/ATT_EMP_A2_2025-02-10`).set({
        companyId: compA,
        employeeId: 'EMP_A2',
        employeeName: 'Alpha Two',
        date: '2025-02-10',
        status: 'Present',
        checkIn: '09:10 AM',
      });
      await adminDb.doc(`companies/${compB}/attendance/ATT_EMP_B1_2025-02-10`).set({
        companyId: compB,
        employeeId: 'EMP_B1',
        employeeName: 'Beta One',
        date: '2025-02-10',
        status: 'Present',
        checkIn: '09:00 AM',
      });

      const claims = { companyId: compA, role: 'admin', employeeId: 'ADMIN01' };
      await adminAuth.createUser({ uid: uidAdmA }).catch(() => {});
      await adminAuth.setCustomUserClaims(uidAdmA, claims);
      const token = await adminAuth.createCustomToken(uidAdmA, claims);
      const app = initializeApp({ apiKey: 'emulator-key', projectId: PROJECT_ID }, `adm_${suffix}`);
      apps.push(app);
      const auth = getAuth(app);
      connectAuthEmulator(auth, `http://${authHost}:${authPort}`, { disableWarnings: true });
      await signInWithCustomToken(auth, token);
      const admDb = getFirestore(app);
      connectFirestoreEmulator(admDb, fsHost, fsPort);

      // Admin fetches only EMP_A1's February 2025 records (should NOT return EMP_A2)
      const empA1Records = await dbServiceMod.dbService.getAttendanceRecords(
        { companyId: compA, role: 'employee', employeeId: 'EMP_A1' },
        { startDate: '2025-02-01', endDate: '2025-02-28', dbOverride: admDb }
      );
      assert.equal(empA1Records.length, 1);
      assert.equal(empA1Records[0].employeeId, 'EMP_A1');
      assert.equal(empA1Records[0].date, '2025-02-10');

      // Admin can also open EMP_A2 (different employee / different manager) in the same company
      const empA2Records = await dbServiceMod.dbService.getAttendanceRecords(
        { companyId: compA, role: 'employee', employeeId: 'EMP_A2' },
        { startDate: '2025-02-01', endDate: '2025-02-28', dbOverride: admDb }
      );
      assert.equal(empA2Records.length, 1);
      assert.equal(empA2Records[0].employeeId, 'EMP_A2');
      assert.equal(empA2Records[0].checkIn, '09:10 AM');

      // Cross-tenant access must be denied by Firestore rules
      await assert.rejects(
        () =>
          getDocs(
            query(
              collection(admDb, 'companies', compB, 'attendance'),
              where('employeeId', '==', 'EMP_B1')
            )
          ),
        /permission|PERMISSION_DENIED/i
      );
      const crossTenantSafe = await dbServiceMod.dbService.getAttendanceRecords(
        { companyId: compB, role: 'employee', employeeId: 'EMP_B1' },
        { startDate: '2025-02-01', endDate: '2025-02-28', dbOverride: admDb }
      );
      assert.equal(crossTenantSafe.length, 0);
    } finally {
      for (const app of apps) {
        await deleteApp(app).catch(() => {});
      }
    }
  }
);
