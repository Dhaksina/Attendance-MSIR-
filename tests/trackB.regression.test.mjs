import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { initializeApp as initAdminApp, getApps } from 'firebase-admin/app';
import { getFirestore as getAdminDb } from 'firebase-admin/firestore';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import jitiFactory from 'jiti';

const jiti = jitiFactory(import.meta.url, { interopDefault: true });
const unwrapDefault = (m) => (m && typeof m === 'object' && 'default' in m ? m.default : m);

const dateUtils = jiti('../src/utils/dateUtils.ts');
const xlsxBuilder = jiti('../src/utils/xlsxBuilder.ts');
const monthlyReport = jiti('../src/utils/monthlyAttendanceReport.ts');
const calendarData = jiti('../src/utils/employeeCalendarData.ts');
const managerScope = jiti('../src/utils/managerScope.ts');
const approvalsModule = jiti('../api/approvals/action.ts');
const adminSettingsHandler = unwrapDefault(jiti('../api/admin/settings.ts'));

const approvalsHandler = unwrapDefault(approvalsModule);

function createMockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    setHeader(k, v) {
      this.headers[k] = v;
      return this;
    },
    send(payload) {
      this.body = typeof payload === 'string' ? JSON.parse(payload) : payload;
      return this;
    },
  };
}

async function callApi(handler, { method = 'POST', body = {}, token = null, ip = '127.0.0.1' }) {
  const req = {
    method,
    body,
    headers: token
      ? { authorization: `Bearer ${token}`, 'x-forwarded-for': ip }
      : { 'x-forwarded-for': ip },
    socket: { remoteAddress: ip },
  };
  const res = createMockRes();
  await handler(req, res);
  return res;
}

async function createTokenWithClaims(auth, uid, claims) {
  await auth.createUser({ uid }).catch(() => {});
  const customToken = await auth.createCustomToken(uid, claims);
  const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  const res = await fetch(
    `http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=emulator-key`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    }
  );
  const data = await res.json();
  if (!res.ok) throw new Error(`Custom token sign-in failed: ${JSON.stringify(data)}`);
  return data.idToken;
}

function makeEmp(overrides = {}) {
  return {
    id: overrides.employeeId || 'EMP100',
    employeeId: overrides.employeeId || 'EMP100',
    fullName: overrides.fullName || 'Test Engineer',
    email: 'test@msir.in',
    phone: '9999999999',
    department: 'Calibration Lab',
    designation: 'Calibration Engineer',
    joiningDate: '2026-01-01',
    isManager: false,
    manager: '',
    managerEmployeeId: null,
    status: 'Active',
    todayStatus: 'Not Checked In',
    avatarUrl: '',
    ...overrides,
  };
}

test('CALC-01: Shared IST Date Utility handles midnight & month transitions cleanly', () => {
  // 2026-11-30T19:00:00Z is 2026-12-01 00:30:00 IST (+05:30), whereas UTC is still Nov 30
  const utcNov30Night = new Date('2026-11-30T19:00:00.000Z');
  assert.equal(utcNov30Night.toISOString().split('T')[0], '2026-11-30');
  assert.equal(dateUtils.getIstDateString(utcNov30Night), '2026-12-01');
  const decParts = dateUtils.getIstNowParts(utcNov30Night);
  assert.equal(decParts.year, 2026);
  assert.equal(decParts.month, 12);
  assert.equal(decParts.month0, 11);
  assert.equal(decParts.day, 1);

  // 2026-10-31T18:35:00Z is 2026-11-01 00:05:00 IST
  const istNov1Midnight = new Date('2026-10-31T18:35:00.000Z');
  assert.equal(dateUtils.getIstDateString(istNov1Midnight), '2026-11-01');

  // Verify fixed non-Claims attendance/calendar files no longer use toISOString().split('T')[0]
  const filesToCheck = [
    'src/components/attendance/AttendanceCalendar.tsx',
    'src/pages/LeaveManagementPage.tsx',
    'src/pages/EmployeeManagementPage.tsx',
    'src/utils/monthlyAttendanceReport.ts',
    'src/utils/employeeCalendarData.ts',
    'src/pages/MonthlyAttendanceReportPage.tsx',
    'src/pages/ReportsPage.tsx',
    'src/pages/DashboardPage.tsx',
  ];
  for (const f of filesToCheck) {
    const content = fs.readFileSync(f, 'utf8');
    assert.equal(
      content.includes("toISOString().split('T')[0]"),
      false,
      `Found unsafe UTC toISOString date slice in ${f}`
    );
  }
});

test('CALC-02: Employee with zero attendance history gets 0 present days and zero synthetic punches', () => {
  const emp = makeEmp({ employeeId: 'EMP99001', joiningDate: '2026-10-01' });
  const systemDate = new Date('2026-10-12T19:00:00+05:30'); // Mon Oct 12 post-cutoff

  const summary = monthlyReport.calculateEmployeeMonthlyAttendance(
    emp,
    2026,
    9, // October (0-indexed)
    [],
    [],
    [],
    systemDate,
    { holidays: monthlyReport.COMPANY_HOLIDAYS_2026, weeklyOffDays: [0, 6], timezone: 'Asia/Kolkata', shiftStart: '09:00', shiftEnd: '17:30' }
  );

  // Oct 1..12: Oct 2 = Holiday (1), Oct 3,4,10,11 = Weekends (4), Elapsed Work Days = Oct 1,5,6,7,8,9,12 (7)
  assert.equal(summary.totalDaysInMonth, 31);
  assert.equal(summary.totalWorkingDays, 7);
  assert.equal(summary.daysPresent, 0);
  assert.equal(summary.halfDays, 0);
  assert.equal(summary.daysAbsent, 7);
  assert.equal(summary.holidays, 2); // Oct 2 Gandhi Jayanti + Oct 20 Dussehra
  assert.equal(summary.weeklyOffDays, 9); // All 9 Saturdays/Sundays in Oct 2026
  assert.equal(summary.totalCheckIns, 0);
  assert.equal(summary.totalWorkingMinutes, 0);
  assert.equal(summary.totalWorkingHours, '0h 00m');
  assert.equal(summary.totalPayableDays, 11); // 2 Holidays + 9 Weekly Offs in Oct 2026
  assert.equal(summary.lossOfPayDays, 7);
});

test('CALC-02/03: Real attendance history used for any employeeId, including Half Day Leave & missing check-out', () => {
  const emp = makeEmp({ employeeId: 'EMP41005', joiningDate: '2026-10-01' });
  const empOther = makeEmp({ employeeId: 'EMP41001', joiningDate: '2026-10-01' });
  const systemDate = new Date('2026-10-07T19:00:00+05:30'); // Wed Oct 7 post-cutoff

  const history = [
    {
      id: 'H1',
      employeeId: 'EMP41005',
      date: '2026-10-01',
      dayName: 'Thu',
      checkIn: '08:58 AM',
      checkOut: '05:32 PM',
      workingMinutes: 514,
      workingHours: '8h 34m',
      breakDuration: '45m',
      status: 'Present',
    },
    {
      id: 'H2',
      employeeId: 'EMP41005',
      date: '2026-10-05',
      dayName: 'Mon',
      checkIn: '09:25 AM',
      checkOut: '02:00 PM',
      workingMinutes: 275,
      workingHours: '4h 35m',
      breakDuration: '0m',
      status: 'Half Day Leave',
    },
    {
      id: 'H3',
      employeeId: 'EMP41005',
      date: '2026-10-06',
      dayName: 'Tue',
      checkIn: '09:00 AM',
      checkOut: null, // Incomplete punch (no check-out)
      workingMinutes: 0,
      workingHours: '-',
      breakDuration: '-',
      status: 'Present',
    },
    // Different employee record must not bleed into EMP41005
    {
      id: 'H4',
      employeeId: 'EMP41001',
      date: '2026-10-07',
      dayName: 'Wed',
      checkIn: '08:50 AM',
      checkOut: '05:30 PM',
      workingMinutes: 520,
      workingHours: '8h 40m',
      breakDuration: '45m',
      status: 'Present',
    },
  ];

  const approvedHalfDayLeave = [
    {
      id: 'LR-HALF',
      employeeId: 'EMP41005',
      category: 'Leave',
      leaveType: 'Half Day Leave',
      fromDate: '2026-10-05',
      toDate: '2026-10-05',
      days: 0.5,
      reason: 'Personal',
      status: 'Approved',
      appliedDate: '2026-10-04',
    },
  ];
  const summary = monthlyReport.calculateEmployeeMonthlyAttendance(
    emp,
    2026,
    9,
    approvedHalfDayLeave,
    [],
    history,
    systemDate,
    { holidays: monthlyReport.COMPANY_HOLIDAYS_2026, weeklyOffDays: [0, 6], timezone: 'Asia/Kolkata', shiftStart: '09:00', shiftEnd: '17:30' }
  );

  // Elapsed Mon-Fri Oct 1..7 excl Oct 2 holiday: Oct 1, 5, 6, 7 = 4 working days
  assert.equal(summary.totalWorkingDays, 4);
  assert.equal(summary.daysPresent, 2); // Oct 1 + Oct 5 (half-day punch + approved 0.5-day leave = full payable)
  assert.equal(summary.halfDays, 0);
  assert.equal(summary.daysAbsent, 1); // Oct 7 unpunched
  assert.equal(summary.totalCheckIns, 3);
  assert.equal(summary.totalCheckOuts, 2);
  assert.equal(summary.missingAttendanceRecords, 1); // Oct 6 missing check-out
  assert.equal(summary.totalWorkingMinutes, 514 + 275); // No fabricated minutes for Oct 6!

  // Ensure Oct 6 record stays checkOut: null
  const oct6 = summary.dailyRecords.find((d) => d.date === '2026-10-06');
  assert.equal(oct6.checkIn, '09:00 AM');
  assert.equal(oct6.checkOut, null);

  // Ensure EMP41001 computes only its own punch (Oct 7 present)
  const otherSummary = monthlyReport.calculateEmployeeMonthlyAttendance(
    empOther,
    2026,
    9,
    [],
    [],
    history,
    systemDate
  );
  assert.equal(otherSummary.daysPresent, 1);
});

test('CALC-04: Mid-month joining date, future dates, weekends, holidays excluded accurately', () => {
  const emp = makeEmp({ employeeId: 'EMP_MID', joiningDate: '2026-10-15' });
  const systemDate = dateUtils.parseIsoDateLocal('2026-10-22'); // Thu Oct 22

  const summary = monthlyReport.calculateEmployeeMonthlyAttendance(
    emp,
    2026,
    9, // October 2026
    [],
    [],
    [],
    systemDate,
    { holidays: monthlyReport.COMPANY_HOLIDAYS_2026, weeklyOffDays: [0, 6], timezone: 'Asia/Kolkata', shiftStart: '09:00', shiftEnd: '17:30' }
  );

  // Pre-joining Oct 1..14 must be Not Applicable (so Oct 2 holiday & Oct 3,4,10,11 weekends are NOT counted!)
  assert.equal(
    summary.dailyRecords.filter((d) => d.date <= '2026-10-14' && d.status === 'Not Applicable').length,
    14
  );
  // Future Oct 23..31 must be Upcoming / future Weekly Off (9 days; Oct 24,25,31 weekends are NOT counted!)
  assert.equal(summary.dailyRecords.filter((d) => d.status === 'Upcoming').length, 6);
  assert.equal(
    summary.dailyRecords.filter(
      (d) => d.date >= '2026-10-23' && (d.status === 'Upcoming' || d.status === 'Weekly Off')
    ).length,
    9
  );
  // Remaining Oct 15..22 (8 days): Oct 17,18 Weekend (2), Oct 20 Dussehra Holiday (1), Working (15,16,19,21,22 = 5)
  assert.equal(summary.weeklyOffDays, 5); // Oct 17, 18 elapsed + Oct 24, 25, 31 future weekly offs
  assert.equal(summary.holidays, 1);
  assert.equal(summary.totalWorkingDays, 5);
  assert.equal(summary.totalPayableDays, 6); // 5 weekly offs (Oct 17,18,24,25,31) + 1 holiday (Oct 20)

  // Month lengths Dec vs Nov
  assert.equal(dateUtils.getDaysInMonthUtc(2026, 10), 30); // Nov
  assert.equal(dateUtils.getDaysInMonthUtc(2026, 11), 31); // Dec
  assert.equal(dateUtils.getDaysInMonthUtc(2027, 0), 31); // Jan
});

test('LV-03/04: Working days exclude weekends & holidays; Pending leaves never override Holidays/Weekends', () => {
  const holidaySet = new Set(monthlyReport.COMPANY_HOLIDAYS_2026.map((h) => h.date));

  // Oct 1 (Thu) .. Oct 5 (Mon): Oct 2 = Holiday, Oct 3-4 = Weekend => 2 working days
  assert.equal(dateUtils.countWorkingDaysIso('2026-10-01', '2026-10-05', holidaySet), 2);
  // Reversed range returns 0
  assert.equal(dateUtils.countWorkingDaysIso('2026-10-10', '2026-10-05', holidaySet), 0);

  const emp = makeEmp({ employeeId: 'EMP_CAL', joiningDate: '2026-09-01' });
  const pendingLeave = [
    {
      id: 'LR-PEND',
      employeeId: 'EMP_CAL',
      category: 'Leave',
      leaveType: 'Casual Leave',
      fromDate: '2026-10-01',
      toDate: '2026-10-05',
      days: 2,
      reason: 'Trip',
      status: 'Pending',
      appliedDate: '2026-09-29',
    },
  ];
  const systemDate = dateUtils.parseIsoDateLocal('2026-10-06');
  const cal = calendarData.computeEmployeeMonthCalendar(
    emp,
    2026,
    9,
    [],
    pendingLeave,
    [],
    systemDate,
    { holidays: monthlyReport.COMPANY_HOLIDAYS_2026, weeklyOffDays: [0, 6], timezone: 'Asia/Kolkata', shiftStart: '09:00', shiftEnd: '17:30' }
  );

  const getCell = (dateStr) => cal.cells.find((c) => c.dateStr === dateStr);
  assert.equal(getCell('2026-10-02').status, 'Holiday');
  assert.equal(getCell('2026-10-03').status, 'Weekend');
  assert.equal(getCell('2026-10-04').status, 'Weekend');
  assert.equal(getCell('2026-10-01').status, 'Absent');
  assert.equal(getCell('2026-10-05').status, 'Absent');
});

test('EXP-01/02: Genuine XLSX ZIP generation, XML escaping, and CSV formula-injection neutralization', () => {
  assert.equal(xlsxBuilder.sanitizeCsvCell('=CMD("calc")'), `"'=CMD(""calc"")"`);
  assert.equal(xlsxBuilder.sanitizeCsvCell('+1+1'), '\'+1+1');
  assert.equal(xlsxBuilder.sanitizeCsvCell('-2+3'), '\'-2+3');
  assert.equal(xlsxBuilder.sanitizeCsvCell('@SUM(A1:A2)'), '\'@SUM(A1:A2)');
  assert.equal(xlsxBuilder.sanitizeCsvCell('O"Neill, Ravi'), '"O""Neill, Ravi"');

  const emp = makeEmp({
    employeeId: 'EMP41099',
    fullName: '=HYPERLINK("http://bad","Click") & <Admin>',
    department: 'R&D "Calibration" Lab',
  });
  const summary = monthlyReport.calculateEmployeeMonthlyAttendance(
    emp,
    2026,
    9,
    [],
    [],
    [],
    dateUtils.parseIsoDateLocal('2026-10-05')
  );

  const csv = monthlyReport.generateMonthlyAttendanceCSV([summary], 9, 2026);
  assert.equal(csv.includes('"=HYPERLINK'), false, 'Formula in CSV must be prefixed before quoting');
  assert.equal(csv.includes("'=HYPERLINK"), true);

  const xlsxBytes = monthlyReport.generateMonthlyAttendanceXlsxBytes([summary], 9, 2026, true);
  // ZIP magic signature PK\x03\x04
  assert.equal(xlsxBytes[0], 0x50);
  assert.equal(xlsxBytes[1], 0x4b);
  assert.equal(xlsxBytes[2], 0x03);
  assert.equal(xlsxBytes[3], 0x04);

  const rawText = Buffer.from(xlsxBytes).toString('utf8');
  assert.equal(rawText.includes('[Content_Types].xml'), true);
  assert.equal(rawText.includes('xl/workbook.xml'), true);
  assert.equal(rawText.includes('xl/worksheets/sheet1.xml'), true);
  assert.equal(rawText.includes('xl/worksheets/sheet2.xml'), true);
  // Properly XML-escaped "&" and "<"
  assert.equal(rawText.includes('R&amp;D &quot;Calibration&quot; Lab'), true);
  assert.equal(rawText.includes('&lt;Admin&gt;'), true);

  // Confirm MonthlyAttendanceReportPage quick export passes overrides instead of stale state
  const reportPageSrc = fs.readFileSync('src/pages/MonthlyAttendanceReportPage.tsx', 'utf8');
  assert.equal(reportPageSrc.includes("handleExecuteExport({ format: 'xlsx', detailLevel: 'summary', scope: 'all' })"), true);
  assert.equal(reportPageSrc.includes("handleExecuteExport({ format: 'csv', detailLevel: 'summary', scope: 'all' })"), true);
  assert.equal(reportPageSrc.includes('.xls\''), false);
});

test('RPT-01/02, SET-01 & MGR-03: Manager empty team scoping, no mock stats/HQ fallback', () => {
  const managerWithZeroTeam = managerScope.getAssignedEmployeesForManager(
    [makeEmp({ employeeId: 'EMP101', managerEmployeeId: 'MGR999' })],
    'MGR_EMPTY'
  );
  assert.equal(managerWithZeroTeam.length, 0);

  const locModalSrc = fs.readFileSync('src/components/attendance/EmployeeLocationModal.tsx', 'utf8');
  assert.equal(locModalSrc.includes('OFFICE_GEOFENCE'), false);
  assert.equal(locModalSrc.includes("setActivePin('check-in')"), true);
  assert.equal(locModalSrc.includes('Location Coordinates Unavailable'), true);

  const settingsSrc = fs.readFileSync('src/pages/SettingsPage.tsx', 'utf8');
  assert.equal(settingsSrc.includes('Manage Passkeys'), false);
  assert.equal(settingsSrc.includes('Two-Factor Authentication'), false);
  assert.equal(settingsSrc.includes('AttendancePolicyV2Editor'), true);

  const reportsSrc = fs.readFileSync('src/pages/ReportsPage.tsx', 'utf8');
  assert.equal(reportsSrc.includes('departmentStatsMock'), false);
  assert.equal(reportsSrc.includes('09:08 AM'), false);
  assert.equal(reportsSrc.includes('95.4%'), false);

  const adminDashSrc = fs.readFileSync('src/pages/AdminDashboardPage.tsx', 'utf8');
  assert.equal(adminDashSrc.includes('departmentStatsMock'), false);
  assert.equal(adminDashSrc.includes("month: 'May', rate: 91.2"), false);
});

test('Emulator Integration: Leave approvals (Unpaid LOP, Half Day Leave, Comp Off), historical Reg todayDate guard & SET-01 settings rules', async (t) => {
  if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST) {
    t.skip('Firebase Emulators not active');
    return;
  }

  const projectId = process.env.FIREBASE_PROJECT_ID || process.env.GCLOUD_PROJECT || 'attendancemsir';
  process.env.FIREBASE_PROJECT_ID = projectId;
  const [fsHost, fsPortStr] = process.env.FIRESTORE_EMULATOR_HOST.split(':');
  const rules = fs.readFileSync('firestore.rules', 'utf8');

  const testEnv = await initializeTestEnvironment({
    projectId,
    firestore: { host: fsHost, port: Number(fsPortStr), rules },
  });

  if (!getApps().length) {
    initAdminApp({ projectId });
  }
  const { getAuth: getAdminAuth } = await import('firebase-admin/auth');
  const adminDb = getAdminDb();
  const adminAuth = getAdminAuth();
  const companyId = 'trackb_test_co';

  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'companies', companyId, 'employees', 'admin'), {
      id: 'admin',
      employeeId: 'admin',
      authUid: 'tb-admin',
      fullName: 'TrackB Admin',
      role: 'admin',
      status: 'Active',
      companyId,
    });
    await setDoc(doc(db, 'companies', companyId, 'employees', 'EMP701'), {
      id: 'EMP701',
      employeeId: 'EMP701',
      authUid: 'tb-emp701',
      fullName: 'Suresh Engineer',
      role: 'employee',
      status: 'Active',
      companyId,
      managerEmployeeId: 'MGR701',
      todayStatus: 'Present',
      todayDate: '2099-01-01', // sentinel to verify historical regularization does not overwrite todayStatus
      todayCheckIn: '08:59 AM',
    });
    await setDoc(doc(db, 'companies', companyId, 'leave_balances', 'EMP701'), {
      casualLeave: { available: 8, total: 8, used: 0 },
      sickLeave: { available: 5, total: 5, used: 0 },
      earnedLeave: { available: 12, total: 12, used: 0 },
      permissionsRemaining: 2,
    });
    await setDoc(doc(db, 'companies', companyId, 'leave_requests', 'LR_LOP'), {
      id: 'LR_LOP',
      companyId,
      employeeId: 'EMP701',
      managerEmployeeId: 'MGR701',
      category: 'Leave',
      leaveType: 'Unpaid Leave (LOP)',
      fromDate: '2026-10-08',
      toDate: '2026-10-09',
      days: 2,
      status: 'Pending',
    });
    await setDoc(doc(db, 'companies', companyId, 'leave_requests', 'LR_HALF'), {
      id: 'LR_HALF',
      companyId,
      employeeId: 'EMP701',
      managerEmployeeId: 'MGR701',
      category: 'Leave',
      leaveType: 'Half Day Leave',
      fromDate: '2026-10-12',
      toDate: '2026-10-12',
      days: 0.5,
      status: 'Pending',
    });
    await setDoc(doc(db, 'companies', companyId, 'leave_requests', 'LR_COMP'), {
      id: 'LR_COMP',
      companyId,
      employeeId: 'EMP701',
      managerEmployeeId: 'MGR701',
      category: 'Leave',
      leaveType: 'Compensatory Off',
      fromDate: '2026-10-13',
      toDate: '2026-10-13',
      days: 1,
      status: 'Pending',
    });
    await setDoc(doc(db, 'companies', companyId, 'comp_off_ledger', 'COMP_EARN_EMP701_2026-10-04'), {
      id: 'COMP_EARN_EMP701_2026-10-04',
      companyId,
      employeeId: 'EMP701',
      employeeName: 'Suresh Engineer',
      managerEmployeeId: 'MGR701',
      earnedDate: '2026-10-04',
      attendanceId: 'EMP701_2026-10-04',
      status: 'Available',
      approvedBy: 'admin',
      createdAt: '2026-10-05T09:00:00Z',
    });
    await setDoc(doc(db, 'companies', companyId, 'regularization_requests', 'REG_HIST'), {
      id: 'REG_HIST',
      companyId,
      employeeId: 'EMP701',
      managerEmployeeId: 'MGR701',
      date: '2026-10-05', // Historical past date!
      requestedCheckIn: '09:00 AM',
      requestedCheckOut: '05:30 PM',
      reason: 'Forgot biometric punch',
      status: 'Pending',
    });
  });

  const adminToken = await createTokenWithClaims(adminAuth, 'tb-admin', {
    companyId,
    role: 'admin',
    employeeId: 'admin',
  });

  // 1. Approve Unpaid Leave -> 0 quota deducted from casual/sick/earned
  const resLop = await callApi(approvalsHandler, {
    token: adminToken,
    body: { entity: 'leave', requestId: 'LR_LOP', decision: 'Approved' },
  });
  assert.equal(resLop.statusCode, 200);
  let balSnap = await adminDb.doc(`companies/${companyId}/leave_balances/EMP701`).get();
  assert.equal(balSnap.data().casualLeave.available, 8);
  assert.equal(balSnap.data().unpaidLeaveUsed, 2);

  // 2. Approve Half Day Leave -> 0.5 deducted cleanly from casualLeave (7.5 remaining)
  const resHalf = await callApi(approvalsHandler, {
    token: adminToken,
    body: { entity: 'leave', requestId: 'LR_HALF', decision: 'Approved' },
  });
  assert.equal(resHalf.statusCode, 200);
  balSnap = await adminDb.doc(`companies/${companyId}/leave_balances/EMP701`).get();
  assert.equal(balSnap.data().casualLeave.available, 7.5);
  assert.equal(balSnap.data().casualLeave.used, 0.5);

  // 3. Approve Compensatory Off -> does NOT subtract from casualLeave, atomically marks Sunday Comp Off credit as Used
  const resComp = await callApi(approvalsHandler, {
    token: adminToken,
    body: { entity: 'leave', requestId: 'LR_COMP', decision: 'Approved' },
  });
  assert.equal(resComp.statusCode, 200);
  balSnap = await adminDb.doc(`companies/${companyId}/leave_balances/EMP701`).get();
  assert.equal(balSnap.data().casualLeave.available, 7.5);
  assert.equal(balSnap.data().specialLeaveUsed, 1);
  const compCreditAfter = await adminDb.doc(`companies/${companyId}/comp_off_ledger/COMP_EARN_EMP701_2026-10-04`).get();
  assert.equal(compCreditAfter.data().status, 'Used');
  assert.equal(compCreditAfter.data().usedLeaveRequestId, 'LR_COMP');

  // 4. Approve historical regularization -> writes 2026-10-05 attendance doc without clobbering todayStatus/todayDate
  const resReg = await callApi(approvalsHandler, {
    token: adminToken,
    body: { entity: 'regularization', requestId: 'REG_HIST', decision: 'Approved' },
  });
  assert.equal(resReg.statusCode, 200);
  const empAfter = await adminDb.doc(`companies/${companyId}/employees/EMP701`).get();
  assert.equal(empAfter.data().todayDate, '2099-01-01');
  assert.equal(empAfter.data().todayStatus, 'Present');

  // 5. SET-01 Security Rules (Phase 1A Locked): Direct client writes denied even for Admin; /api/admin/settings enforces Admin + bounds
  const adminCtx = testEnv.authenticatedContext('tb-admin', {
    companyId,
    role: 'admin',
    employeeId: 'admin',
  });
  const empCtx = testEnv.authenticatedContext('tb-emp701', {
    companyId,
    role: 'employee',
    employeeId: 'EMP701',
  });
  await assertFails(
    setDoc(doc(adminCtx.firestore(), 'companies', companyId, 'settings', 'attendance'), {
      companyId,
      gracePeriodMinutes: 999,
    })
  );
  await assertFails(
    setDoc(doc(empCtx.firestore(), 'companies', companyId, 'settings', 'attendance'), {
      companyId,
      gracePeriodMinutes: 999,
    })
  );

  // Test verified /api/admin/settings endpoint (Admin allowed; Employee blocked; graceCutoffMinutes & audit logs persisted)
  const tbEmpToken = await createTokenWithClaims(adminAuth, 'tb-emp701', {
    companyId,
    role: 'employee',
    employeeId: 'EMP701',
  });

  const callSettings = async (token, body) => {
    const res = createMockRes();
    await adminSettingsHandler({ method: 'POST', headers: { authorization: `Bearer ${token}` }, body, socket: {} }, res);
    return res;
  };
  const rEmpSet = await callSettings(tbEmpToken, { shiftStart: '09:00', shiftEnd: '17:30', gracePeriodMinutes: 10, geofenceRadiusMeters: 2000, autoCheckout: true });
  assert.equal(rEmpSet.statusCode, 403);
  const rAdmSet = await callSettings(adminToken, { shiftStart: '09:00', shiftEnd: '17:30', gracePeriodMinutes: 10, geofenceRadiusMeters: 2000, autoCheckout: true });
  assert.equal(rAdmSet.statusCode, 200);

  const settingsRead = await assertSucceeds(
    getDoc(doc(empCtx.firestore(), 'companies', companyId, 'settings', 'attendance'))
  );
  assert.equal(settingsRead.data().gracePeriodMinutes, 10);
  assert.equal(settingsRead.data().graceCutoffMinutes, 550);

  await testEnv.cleanup();
});

test('CALC-06: Option A counts worked weekly-off/holiday hours & punches without inflating Present Days (EMP41001 & EMP41005)', () => {
  const decSystemDate = dateUtils.parseIsoDateLocal('2026-12-14');
  const policy = {
    weeklyOffDays: [0, 6],
    holidays: [{ date: '2026-12-25', name: 'Christmas', type: 'National' }],
  };

  // Seeded EMP41001: Sunday 2026-12-13 Present (8h 30m)
  const emp41001 = makeEmp({ employeeId: 'EMP41001', fullName: 'Ajeeth Kumar', joiningDate: '2026-09-01' });
  const emp41001Hist = [
    {
      id: 'EMP41001_2026-12-13',
      employeeId: 'EMP41001',
      date: '2026-12-13',
      checkIn: '09:05 AM',
      checkOut: '05:35 PM',
      workingMinutes: 510,
      workingHours: '8h 30m',
      status: 'Present',
    },
  ];

  // Seeded EMP41005: Weekday Friday 2026-12-11 Client On-Site Present (8h 38m)
  const emp41005 = makeEmp({ employeeId: 'EMP41005', fullName: 'Sangeetha', joiningDate: '2026-09-01' });
  const emp41005Hist = [
    {
      id: 'EMP41005_2026-12-11',
      employeeId: 'EMP41005',
      date: '2026-12-11',
      checkIn: '09:02 AM',
      checkOut: '05:40 PM',
      workingMinutes: 518,
      workingHours: '8h 38m',
      status: 'Present',
    },
  ];

  const approvedSundayCredits = [
    {
      employeeId: 'EMP41001',
      earnedDate: '2026-12-13',
      status: 'Available',
    },
  ];
  const sum1 = monthlyReport.calculateEmployeeMonthlyAttendance(
    emp41001,
    2026,
    11,
    [],
    [],
    emp41001Hist,
    decSystemDate,
    policy,
    approvedSundayCredits
  );
  assert.equal(sum1.totalWorkingDays, 10);
  assert.equal(sum1.daysPresent, 0, 'Normal Mon-Fri Present Days remain separate under Option A');
  assert.equal(sum1.workedOffDays, 1, 'Worked Sunday tracked separately in workedOffDays');
  assert.equal(sum1.totalCheckIns, 1);
  assert.equal(sum1.totalCheckOuts, 1);
  assert.equal(sum1.totalWorkingMinutes, 510);
  assert.equal(sum1.totalWorkingHours, '8h 30m');
  assert.equal(sum1.avgDailyWorkingHours, '8h 30m');
  assert.equal(sum1.totalPayableDays, 9, 'Monthly weekly offs + holidays payable; Comp Off stays separate');
  assert.equal(sum1.attendancePercentage, 0);

  const sum5 = monthlyReport.calculateEmployeeMonthlyAttendance(
    emp41005,
    2026,
    11,
    [],
    [],
    emp41005Hist,
    decSystemDate,
    policy
  );
  assert.equal(sum5.totalWorkingDays, 10);
  assert.equal(sum5.daysPresent, 1);
  assert.equal(sum5.workedOffDays, 0);
  assert.equal(sum5.totalWorkingMinutes, 518);
  assert.equal(sum5.totalWorkingHours, '8h 38m');
  assert.equal(sum5.totalPayableDays, 10);

  // Worked Holiday + Worked Weekend with missing check-out
  const holEmp = makeEmp({ employeeId: 'EMP_HOL', joiningDate: '2026-09-01' });
  const holHist = [
    {
      id: 'HOL_1',
      employeeId: 'EMP_HOL',
      date: '2026-12-25', // Christmas Holiday
      checkIn: '10:00 AM',
      checkOut: '02:00 PM',
      workingMinutes: 240,
      workingHours: '4h 00m',
      status: 'Present',
    },
    {
      id: 'SAT_OPEN',
      employeeId: 'EMP_HOL',
      date: '2026-12-12', // Saturday Weekly Off missing check-out
      checkIn: '09:30 AM',
      checkOut: null,
      workingMinutes: 0,
      workingHours: '-',
      status: 'Present',
    },
  ];
  const holSum = monthlyReport.calculateEmployeeMonthlyAttendance(
    holEmp,
    2026,
    11,
    [],
    [],
    holHist,
    dateUtils.parseIsoDateLocal('2026-12-26'),
    policy,
    [{ employeeId: 'EMP_HOL', earnedDate: '2026-12-12', status: 'Available' }]
  );
  assert.equal(holSum.daysPresent, 0);
  assert.equal(holSum.workedOffDays, 2);
  assert.equal(holSum.totalWorkingHours, '4h 00m');
  assert.equal(holSum.totalCheckIns, 2);
  assert.equal(holSum.totalCheckOuts, 1);
  assert.equal(holSum.missingAttendanceRecords, 1);

  // CSV & XLSX exports include Worked Off/Hol Days cleanly
  const csv = monthlyReport.generateMonthlyAttendanceCSV([sum1, sum5], 11, 2026);
  assert.equal(csv.includes('Worked Off/Hol Days'), true);
  assert.equal(csv.includes('8h 30m'), true);

  // Manager Calendar view reflects worked off-day punches, hours & policy
  const cal1 = calendarData.computeEmployeeMonthCalendar(
    emp41001,
    2026,
    11,
    emp41001Hist,
    [],
    [],
    decSystemDate,
    policy,
    approvedSundayCredits
  );
  assert.equal(cal1.presentDays, 0);
  assert.equal(cal1.workedOffDays, 1);
  assert.equal(cal1.totalWorkingMinutes, 510);
  assert.equal(cal1.totalWorkingHours, '8h 30m');
  const sunCell = cal1.cells.find((c) => c.dateStr === '2026-12-13');
  assert.equal(sunCell.status, 'Weekly Off – Approved');
  assert.equal(sunCell.workedOnOffDay, true);
  assert.equal(sunCell.checkIn, '09:05 AM');
  assert.equal(sunCell.checkOut, '05:35 PM');
  assert.equal(sunCell.workingHours, '8h 30m');
  assert.equal(sunCell.subLabel, 'WO Approved • 8h 30m');

  const cal5 = calendarData.computeEmployeeMonthCalendar(
    emp41005,
    2026,
    11,
    emp41005Hist,
    [],
    [],
    decSystemDate,
    policy
  );
  assert.equal(cal5.presentDays, 1);
  assert.equal(cal5.workedOffDays, 0);
  assert.equal(cal5.totalWorkingHours, '8h 38m');

  // Verify ManagerDashboardPage passes attendanceCalendarPolicy to computeEmployeeMonthCalendar
  const mgrPageSrc = fs.readFileSync('src/pages/ManagerDashboardPage.tsx', 'utf8');
  assert.equal(mgrPageSrc.includes('attendanceCalendarPolicy'), true);
});
