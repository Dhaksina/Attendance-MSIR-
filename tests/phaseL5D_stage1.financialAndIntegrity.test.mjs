import test from 'node:test';
import assert from 'node:assert/strict';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const punchHandler = jiti('../api/attendance/punch.ts').default;
const approvalsHandler = jiti('../api/approvals/action.ts').default;
const settingsHandler = jiti('../api/admin/settings.ts').default;
const compOffHandler = jiti('../api/attendance/comp-off.ts').default;
const companyBillingHandler = jiti('../api/auth/_companyBilling.ts').default;
const saasHandler = jiti('../api/saas/index.ts').default;
const { getAdminAuth, getAdminDb } = jiti('../api/_lib/firebaseAdmin.ts');
const { resolveDailyAttendanceStatus, getAbsenceCutoffMinutes } = jiti(
  '../src/utils/attendanceStatusEngine.ts'
);

const EMULATOR_READY =
  Boolean(process.env.FIRESTORE_EMULATOR_HOST) && Boolean(process.env.FIREBASE_AUTH_EMULATOR_HOST);

async function createToken(auth, email, claims) {
  const u = await auth.createUser({ email, password: 'Password@123' });
  await auth.setCustomUserClaims(u.uid, claims);
  const customToken = await auth.createCustomToken(u.uid, claims);
  const signInRes = await fetch(
    `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=demo`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    }
  );
  const json = await signInRes.json();
  return { uid: u.uid, idToken: json.idToken };
}

async function callHandler(handler, { method = 'POST', url = '/', token = null, query = {}, body = {} }) {
  let statusCode = 200;
  let payload = null;
  const headers = {};
  const req = {
    method,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    query,
    body,
  };
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(data) {
      payload = data;
      return this;
    },
    send(data) {
      payload = typeof data === 'string' ? JSON.parse(data) : data;
      return this;
    },
    setHeader(k, v) {
      headers[k] = v;
    },
  };
  await handler(req, res);
  return { statusCode, payload, headers };
}

test('L5-D.2 Stage 1 Unit: Regularized net minutes with break deduction & overnight late/early/cutoff', () => {
  const dayPolicy = {
    shiftStart: '09:00',
    shiftEnd: '18:00',
    gracePeriodMinutes: 10,
    weeklyOffDays: [0],
    holidays: [],
    timezone: 'Asia/Kolkata',
    workingHourThresholds: {
      enabled: true,
      fullDayMinMinutes: 480,
      halfDayMinMinutes: 240,
    },
  };

  // 1. Regularized record with 480m gross and 45m break -> 435m net -> Half Day (not Present)
  const netRegResult = resolveDailyAttendanceStatus({
    employee: { employeeId: 'EMP_U1', joiningDate: '2025-01-01' },
    dateStr: '2026-08-10',
    nowIst: { dateStr: '2026-08-11', minutesSinceMidnight: 600 },
    policy: dayPolicy,
    attendanceRecord: {
      id: 'EMP_U1_2026-08-10',
      employeeId: 'EMP_U1',
      date: '2026-08-10',
      dayName: 'Monday',
      checkIn: '09:00 AM',
      checkOut: '05:00 PM',
      grossWorkedMinutes: 480,
      deductedBreakMinutes: 45,
      netWorkedMinutes: 435,
      workingMinutes: 435,
      workingHours: '7h 15m',
      breakDuration: '45m',
      status: 'Present',
    },
    regularizationsForDate: [
      {
        id: 'REG_U1',
        employeeId: 'EMP_U1',
        date: '2026-08-10',
        status: 'Approved',
        requestedCheckIn: '09:00 AM',
        requestedCheckOut: '05:00 PM',
      },
    ],
  });
  assert.equal(netRegResult.workingMinutes, 435, 'Regularized status must use net worked minutes after break deduction');
  assert.equal(netRegResult.status, 'Half Day', '435m net < 480m fullDayMinMinutes must resolve to Half Day');

  // 1b. Regularized record with 0 netWorkedMinutes (break deduction == gross) must stay 0, not fall back to gross
  const zeroNetRegResult = resolveDailyAttendanceStatus({
    employee: { employeeId: 'EMP_U1', joiningDate: '2025-01-01' },
    dateStr: '2026-08-11',
    nowIst: { dateStr: '2026-08-12', minutesSinceMidnight: 600 },
    policy: dayPolicy,
    attendanceRecord: {
      id: 'EMP_U1_2026-08-11',
      employeeId: 'EMP_U1',
      date: '2026-08-11',
      dayName: 'Tuesday',
      checkIn: '09:00 AM',
      checkOut: '10:00 AM',
      grossWorkedMinutes: 60,
      deductedBreakMinutes: 60,
      netWorkedMinutes: 0,
      workingMinutes: 0,
      workingHours: '0h 0m',
      breakDuration: '60m',
      status: 'Absent',
    },
    regularizationsForDate: [
      {
        id: 'REG_U1_ZERO',
        employeeId: 'EMP_U1',
        date: '2026-08-11',
        status: 'Approved',
        requestedCheckIn: '09:00 AM',
        requestedCheckOut: '10:00 AM',
      },
    ],
  });
  assert.equal(zeroNetRegResult.workingMinutes, 0, 'Zero netWorkedMinutes must not fall back to gross punch minutes');

  // 2. Overnight shift (22:00 - 06:00) cutoff, late arrival (00:15 AM), and early departure (11:30 PM)
  const nightPolicy = {
    shiftStart: '22:00',
    shiftEnd: '06:00',
    isOvernight: true,
    gracePeriodMinutes: 10,
    absenceProcessingDelayMinutes: 30,
    earlyDeparturePolicy: { enabled: true, toleranceMinutes: 0, mode: 'track_only' },
    weeklyOffDays: [0],
    holidays: [],
    timezone: 'Asia/Kolkata',
    workingHourThresholds: {
      enabled: true,
      fullDayMinMinutes: 450,
      halfDayMinMinutes: 240,
    },
  };

  assert.equal(
    getAbsenceCutoffMinutes(nightPolicy),
    24 * 60 - 1,
    'Overnight shift absence cutoff on shiftDate must not elapse at 06:30 AM'
  );

  // Not Marked at 22:05 PM on shiftDate (not premature Absent)
  const nightBeforeCutoff = resolveDailyAttendanceStatus({
    employee: { employeeId: 'EMP_U2', joiningDate: '2025-01-01' },
    dateStr: '2026-08-10',
    nowIst: { dateStr: '2026-08-10', minutesSinceMidnight: 22 * 60 + 5 },
    policy: nightPolicy,
    attendanceRecord: null,
  });
  assert.equal(nightBeforeCutoff.status, 'Not Marked');

  // Post-midnight arrival at 00:15 AM (grace cutoff 22:10 -> 125m late) & early checkout at 05:30 AM (30m early)
  const nightLateEarly = resolveDailyAttendanceStatus({
    employee: { employeeId: 'EMP_U2', joiningDate: '2025-01-01' },
    dateStr: '2026-08-10',
    nowIst: { dateStr: '2026-08-12', minutesSinceMidnight: 600 },
    policy: nightPolicy,
    attendanceRecord: {
      id: 'EMP_U2_2026-08-10',
      employeeId: 'EMP_U2',
      date: '2026-08-10',
      dayName: 'Monday',
      isOvernight: true,
      checkIn: '12:15 AM',
      checkOut: '05:30 AM',
      workingMinutes: 315,
      workingHours: '5h 15m',
      breakDuration: '0m',
      status: 'Present',
    },
    regularizationsForDate: [
      {
        id: 'REG_U2',
        employeeId: 'EMP_U2',
        date: '2026-08-10',
        status: 'Approved',
        requestedCheckIn: '12:15 AM',
        requestedCheckOut: '05:30 AM',
      },
    ],
  });
  assert.equal(nightLateEarly.isLate, true);
  assert.equal(nightLateEarly.lateMinutes, 125);
  assert.equal(nightLateEarly.isEarlyDeparture, true);
  assert.equal(nightLateEarly.earlyDepartureMinutes, 30);
  assert.equal(nightLateEarly.workingMinutes, 315);

  // Early departure before midnight on overnight shift (22:00 - 23:30 -> 390m early vs 06:00)
  const nightBeforeMidnightEarly = resolveDailyAttendanceStatus({
    employee: { employeeId: 'EMP_U2', joiningDate: '2025-01-01' },
    dateStr: '2026-08-10',
    nowIst: { dateStr: '2026-08-12', minutesSinceMidnight: 600 },
    policy: nightPolicy,
    attendanceRecord: {
      id: 'EMP_U2_2026-08-10',
      employeeId: 'EMP_U2',
      date: '2026-08-10',
      dayName: 'Monday',
      isOvernight: true,
      checkIn: '10:00 PM',
      checkOut: '11:30 PM',
      workingMinutes: 90,
      workingHours: '1h 30m',
      breakDuration: '0m',
      status: 'Present',
    },
  });
  assert.equal(nightBeforeMidnightEarly.isEarlyDeparture, true);
  assert.equal(nightBeforeMidnightEarly.earlyDepartureMinutes, 390);
});

test(
  'L5-D.2 Stage 1 Emulator: Auto-approved OT export, Reg OT reconciliation, Comp Off reversal 409, Sandwich mutual exclusion, Billing suspension & Tenant security',
  { skip: !EMULATOR_READY && 'Requires isolated Firebase Emulator (firebase.ci.json)' },
  async () => {
    const auth = getAdminAuth();
    const db = getAdminDb();
    const ts = Date.now();
    const cid = 'CO_L5D_S1';
    const otherCid = 'CO_L5D_OTHER';

    const [adm, mgr, emp1, emp2, superAdm] = await Promise.all([
      createToken(auth, `adm_${ts}@l5d.local`, { companyId: cid, employeeId: 'ADM_D1', role: 'admin', authVersion: 1 }),
      createToken(auth, `mgr_${ts}@l5d.local`, { companyId: cid, employeeId: 'MGR_D1', role: 'manager', authVersion: 1 }),
      createToken(auth, `emp1_${ts}@l5d.local`, { companyId: cid, employeeId: 'EMP_D1', role: 'employee', authVersion: 1 }),
      createToken(auth, `emp2_${ts}@l5d.local`, { companyId: cid, employeeId: 'EMP_D2', role: 'employee', authVersion: 1 }),
      createToken(auth, `sa_${ts}@l5d.local`, { role: 'super_admin', superAdminId: 'SA_D1', authVersion: 1 }),
    ]);

    await db.doc(`companies/${cid}`).set({
      companyId: cid,
      companyName: 'L5D Test Corp',
      status: 'Active',
      timezone: 'Asia/Kolkata',
    });

    const empBase = {
      companyId: cid,
      status: 'Active',
      joiningDate: '2025-01-01',
      managerEmployeeId: 'MGR_D1',
      authVersion: 1,
    };

    await Promise.all([
      db.doc(`sys_super_admins/SA_D1`).set({
        superAdminId: 'SA_D1',
        role: 'super_admin',
        authUid: superAdm.uid,
        status: 'Active',
        authVersion: 1,
      }),
      db.doc(`companies/${cid}/employees/ADM_D1`).set({
        ...empBase,
        employeeId: 'ADM_D1',
        fullName: 'Admin D1',
        role: 'admin',
        authUid: adm.uid,
        managerEmployeeId: null,
      }),
      db.doc(`sys_auth_directory/${cid}__ADM_D1`).set({
        companyId: cid,
        employeeId: 'ADM_D1',
        authUid: adm.uid,
        role: 'admin',
        authVersion: 1,
      }),
      db.doc(`companies/${cid}/employees/MGR_D1`).set({
        ...empBase,
        employeeId: 'MGR_D1',
        fullName: 'Manager D1',
        role: 'manager',
        authUid: mgr.uid,
        managerEmployeeId: null,
      }),
      db.doc(`companies/${cid}/employees/EMP_D1`).set({
        ...empBase,
        employeeId: 'EMP_D1',
        fullName: 'Employee D1',
        role: 'employee',
        authUid: emp1.uid,
        grossSalaryPaise: 3000000,
      }),
      db.doc(`companies/${cid}/employees/EMP_D2`).set({
        ...empBase,
        employeeId: 'EMP_D2',
        fullName: 'Employee D2',
        role: 'employee',
        authUid: emp2.uid,
        grossSalaryPaise: 3000000,
      }),
    ]);

    // Configure Attendance Policy v2.1 with auto-approved OT (requiresApproval: false)
    const attPolicy = {
      schemaVersion: 2.1,
      versionId: 'v_att_l5d',
      sequenceNumber: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      activeVersionId: 'v_att_l5d',
      status: 'Active',
      effectiveFrom: '2026-01-01',
      timezone: 'Asia/Kolkata',
      weeklyOffDays: [0],
      holidays: [],
      allowMultipleShiftsPerDay: false,
      defaultShiftId: 'GEN',
      shifts: [
        {
          shiftId: 'GEN',
          shiftName: 'General',
          shiftCode: 'GEN',
          startTime: '09:00',
          endTime: '18:00',
          shiftStart: '09:00',
          shiftEnd: '18:00',
          isOvernight: false,
          gracePeriodMinutes: 10,
          autoCheckout: false,
          absenceProcessingDelayMinutes: 30,
          maxShiftDurationMinutes: 960,
          workingHourThresholds: {
            enabled: true,
            fullDayMinMinutes: 480,
            halfDayMinMinutes: 240,
          },
          breakPolicy: {
            enabled: false,
            deductBreakFromWorkingHours: false,
            maxBreaksPerShift: 2,
          },
          overtimePolicy: {
            enabled: true,
            requiresApproval: false,
            minOvertimeMinutes: 30,
            roundingMinutes: 1,
            standardShiftMinutes: 480,
            maxDailyOvertimeMinutes: 240,
          },
          earlyDeparturePolicy: {
            enabled: false,
            toleranceMinutes: 0,
            mode: 'track_only',
          },
        },
      ],
      geofencePolicy: {
        officeLatitude: 13.0827,
        officeLongitude: 80.2707,
        geofenceRadiusMeters: 500,
        maxGpsAccuracyMeters: 200,
        allowRestrictedFieldWork: true,
      },
      officeLatitude: 13.0827,
      officeLongitude: 80.2707,
      geofenceRadiusMeters: 500,
    };
    await Promise.all([
      db.doc(`companies/${cid}/settings/attendance`).set(attPolicy),
      db.doc(`companies/${cid}/settings/attendance_policy/versions/v_att_l5d`).set(attPolicy),
    ]);

    // ----------------------------------------------------------------
    // 1 & 3. Auto-approved OT via punch check-out & payroll export + dup guard
    // ----------------------------------------------------------------
    const nowMs = Date.now();
    const todayIst = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(nowMs));
    const punchMonth = todayIst.slice(0, 7);

    // Seed an open check-in 10 hours ago (600m -> 120m auto-approved OT)
    const openDocId = `EMP_D1_${todayIst}`;
    await db.doc(`companies/${cid}/attendance/${openDocId}`).set({
      id: openDocId,
      companyId: cid,
      employeeId: 'EMP_D1',
      employeeName: 'Employee D1',
      managerEmployeeId: 'MGR_D1',
      date: todayIst,
      shiftId: 'GEN',
      recordKind: 'single_shift',
      checkIn: '08:00 AM',
      checkInTimestampMs: nowMs - 600 * 60000,
      status: 'Checked In',
      breaks: [],
    });

    const punchOutRes = await callHandler(punchHandler, {
      method: 'POST',
      token: emp1.idToken,
      body: {
        action: 'check-out',
        location: {
          locationType: 'Office',
          latitude: 13.0827,
          longitude: 80.2707,
          accuracy: 20,
        },
      },
    });
    assert.equal(punchOutRes.statusCode, 200, `Punch checkout failed: ${JSON.stringify(punchOutRes.payload)}`);
    const autoOtSnap = await db.doc(`companies/${cid}/overtime_requests/OT_AUTO_${openDocId}`).get();
    assert.equal(autoOtSnap.exists, true, 'Auto-approved OT must create OT_AUTO_<attDocId> in overtime_requests');
    assert.equal(autoOtSnap.data().status, 'Approved');
    assert.equal(autoOtSnap.data().autoApproved, true);
    assert.ok(autoOtSnap.data().approvedOvertimeMinutes >= 115);

    // Also seed a legacy auto-approved attendance doc without overtime_requests doc
    const legacyMonth = '2026-06';
    const legacyAttId = `EMP_D2_${legacyMonth}-15`;
    await db.doc(`companies/${cid}/attendance/${legacyAttId}`).set({
      id: legacyAttId,
      companyId: cid,
      employeeId: 'EMP_D2',
      employeeName: 'Employee D2',
      date: `${legacyMonth}-15`,
      shiftId: 'GEN',
      recordKind: 'single_shift',
      checkIn: '09:00 AM',
      checkOut: '07:00 PM',
      netWorkedMinutes: 600,
      workingMinutes: 600,
      overtimeMinutes: 120,
      overtimeStatus: 'Approved',
      approvedOvertimeMinutes: 120,
      status: 'Present',
    });

    // ----------------------------------------------------------------
    // 2. Regularization approval: auto-approved OT + reconciling Approved unexported OT
    // ----------------------------------------------------------------
    const regDate = `${legacyMonth}-18`;
    const regAttId = `EMP_D1_${regDate}`;
    await db.doc(`companies/${cid}/attendance/${regAttId}`).set({
      id: regAttId,
      companyId: cid,
      employeeId: 'EMP_D1',
      employeeName: 'Employee D1',
      date: regDate,
      shiftId: 'GEN',
      recordKind: 'single_shift',
      checkIn: '09:00 AM',
      checkOut: '06:30 PM',
      netWorkedMinutes: 570,
      workingMinutes: 570,
      overtimeMinutes: 90,
      overtimeStatus: 'Approved',
      approvedOvertimeMinutes: 90,
      status: 'Present',
    });
    // Pre-existing Approved unexported OT request for regDate
    await db.doc(`companies/${cid}/overtime_requests/OT_UNEXP_${regDate}`).set({
      id: `OT_UNEXP_${regDate}`,
      companyId: cid,
      employeeId: 'EMP_D1',
      employeeName: 'Employee D1',
      date: regDate,
      shiftId: 'GEN',
      attendanceDocId: regAttId,
      calculatedOvertimeMinutes: 90,
      requestedOvertimeMinutes: 90,
      approvedOvertimeMinutes: 90,
      netWorkedMinutes: 570,
      reason: 'Prior approved OT',
      status: 'Approved',
      createdAt: '2026-06-18T14:00:00.000Z',
      updatedAt: '2026-06-18T14:00:00.000Z',
    });
    // Regularization extends checkout to 07:30 PM (630m -> 150m OT)
    await db.doc(`companies/${cid}/regularization_requests/REG_L5D_1`).set({
      id: 'REG_L5D_1',
      companyId: cid,
      employeeId: 'EMP_D1',
      employeeName: 'Employee D1',
      date: regDate,
      shiftId: 'GEN',
      attendanceDocId: regAttId,
      punchType: 'Missed Check Out',
      requestedCheckIn: '09:00 AM',
      requestedCheckOut: '07:30 PM',
      reason: 'Worked late on deployment',
      status: 'Pending',
      createdAt: '2026-06-19T05:00:00.000Z',
    });

    const regApproveRes = await callHandler(approvalsHandler, {
      method: 'POST',
      token: mgr.idToken,
      body: {
        entity: 'regularization',
        requestId: 'REG_L5D_1',
        decision: 'Approved',
        remarks: 'Verified deployment logs',
      },
    });
    assert.equal(regApproveRes.statusCode, 200, `Reg approval failed: ${JSON.stringify(regApproveRes.payload)}`);
    const reconciledOt = await db.doc(`companies/${cid}/overtime_requests/OT_UNEXP_${regDate}`).get();
    assert.equal(reconciledOt.data().approvedOvertimeMinutes, 150, 'Already-approved unexported OT must reconcile to 150m');
    assert.equal(reconciledOt.data().netWorkedMinutes, 630);

    // Regularization approval with requiresApproval:false and NO prior overtime_requests doc -> creates OT_AUTO_<attId>
    const regAutoDate = `${legacyMonth}-20`;
    const regAutoAttId = `EMP_D2_${regAutoDate}`;
    await db.doc(`companies/${cid}/regularization_requests/REG_L5D_AUTO`).set({
      id: 'REG_L5D_AUTO',
      companyId: cid,
      employeeId: 'EMP_D2',
      employeeName: 'Employee D2',
      date: regAutoDate,
      attendanceDocId: regAutoAttId,
      punchType: 'Both (Full Day)',
      requestedCheckIn: '09:00 AM',
      requestedCheckOut: '07:00 PM',
      reason: 'Full day regularization with auto OT',
      status: 'Pending',
      createdAt: '2026-06-21T05:00:00.000Z',
    });
    const regAutoApproveRes = await callHandler(approvalsHandler, {
      method: 'POST',
      token: mgr.idToken,
      body: {
        entity: 'regularization',
        requestId: 'REG_L5D_AUTO',
        decision: 'Approved',
        remarks: 'Verified full day punch',
      },
    });
    assert.equal(regAutoApproveRes.statusCode, 200);
    const regAutoOtSnap = await db.doc(`companies/${cid}/overtime_requests/OT_AUTO_${regAutoAttId}`).get();
    assert.equal(regAutoOtSnap.exists, true, 'Regularization approval with auto-OT must create OT_AUTO_<attId>');
    assert.equal(regAutoOtSnap.data().approvedOvertimeMinutes, 120);

    // Export OT for punchMonth (auto-approved punch) & legacyMonth (legacy att + reconciled OT)
    const expPunchRes = await callHandler(settingsHandler, {
      method: 'POST',
      token: adm.idToken,
      query: { op: 'payroll-export' },
      body: {
        action: 'create_export_batch',
        exportType: 'overtime_payout',
        payrollPeriod: `OT-${punchMonth}`,
        monthKey: punchMonth,
        idempotencyKey: `L5D_OT_PUNCH_${ts}`,
      },
    });
    assert.equal(expPunchRes.statusCode, 200, `Punch OT export failed: ${JSON.stringify(expPunchRes.payload)}`);
    assert.ok(
      expPunchRes.payload.rows.some((r) => r.employeeId === 'EMP_D1' && r.approvedOvertimeMinutes >= 115),
      'Auto-approved punch OT must be included in payroll export'
    );

    // Duplicate export prevention on same month with new idempotencyKey -> 400 No unexported eligible records
    const dupExpRes = await callHandler(settingsHandler, {
      method: 'POST',
      token: adm.idToken,
      query: { op: 'payroll-export' },
      body: {
        action: 'create_export_batch',
        exportType: 'overtime_payout',
        payrollPeriod: `OT-${punchMonth}`,
        monthKey: punchMonth,
        idempotencyKey: `L5D_OT_PUNCH_DUP_${ts}`,
      },
    });
    assert.equal(dupExpRes.statusCode, 400, 'Already-exported auto-approved OT must not be exported twice');

    const expLegacyRes = await callHandler(settingsHandler, {
      method: 'POST',
      token: adm.idToken,
      query: { op: 'payroll-export' },
      body: {
        action: 'create_export_batch',
        exportType: 'overtime_payout',
        payrollPeriod: `OT-${legacyMonth}`,
        monthKey: legacyMonth,
        idempotencyKey: `L5D_OT_LEG_${ts}`,
      },
    });
    assert.equal(expLegacyRes.statusCode, 200, `Legacy OT export failed: ${JSON.stringify(expLegacyRes.payload)}`);
    assert.ok(
      expLegacyRes.payload.rows.some((r) => r.sourceId === legacyAttId && r.approvedOvertimeMinutes === 120),
      'Legacy auto-approved attendance OT without overtime_requests must be exported'
    );
    assert.ok(
      expLegacyRes.payload.rows.some((r) => r.sourceId === `OT_UNEXP_${regDate}` && r.approvedOvertimeMinutes === 150),
      'Reconciled OT request must be exported with 150m'
    );

    // Regularizing an already-exported legacy attendance doc must NOT create OT_AUTO_<attId>
    await db.doc(`companies/${cid}/regularization_requests/REG_L5D_AFTER_EXP`).set({
      id: 'REG_L5D_AFTER_EXP',
      companyId: cid,
      employeeId: 'EMP_D2',
      employeeName: 'Employee D2',
      date: `${legacyMonth}-15`,
      attendanceDocId: legacyAttId,
      punchType: 'Missed Check Out',
      requestedCheckIn: '09:00 AM',
      requestedCheckOut: '07:30 PM',
      reason: 'Post-export regularization check',
      status: 'Pending',
      createdAt: '2026-06-22T05:00:00.000Z',
    });
    const postExpRegRes = await callHandler(approvalsHandler, {
      method: 'POST',
      token: mgr.idToken,
      body: {
        entity: 'regularization',
        requestId: 'REG_L5D_AFTER_EXP',
        decision: 'Approved',
        remarks: 'Approved post-export',
      },
    });
    assert.equal(postExpRegRes.statusCode, 200);
    const postExpAutoOt = await db.doc(`companies/${cid}/overtime_requests/OT_AUTO_${legacyAttId}`).get();
    assert.equal(postExpAutoOt.exists, false, 'Already-exported legacy attendance doc must not generate OT_AUTO_<attId>');

    // ----------------------------------------------------------------
    // 4 & 5. Comp Off reverse_payout: 409 when exported, 200 when unexported
    // ----------------------------------------------------------------
    await Promise.all([
      db.doc(`companies/${cid}/comp_off_ledger/CO_EXP_1`).set({
        id: 'CO_EXP_1',
        companyId: cid,
        employeeId: 'EMP_D1',
        status: 'Paid',
        payoutId: 'COP_EXP_1',
      }),
      db.doc(`companies/${cid}/comp_off_payouts/COP_EXP_1`).set({
        id: 'COP_EXP_1',
        companyId: cid,
        employeeId: 'EMP_D1',
        monthKey: '2026-06',
        creditIds: ['CO_EXP_1'],
        creditsPaidCount: 1,
        status: 'Generated',
        payrollExportBatchId: 'PAYEXP_COF_TEST',
      }),
      db.doc(`companies/${cid}/comp_off_ledger/CO_UNEXP_1`).set({
        id: 'CO_UNEXP_1',
        companyId: cid,
        employeeId: 'EMP_D1',
        status: 'Paid',
        payoutId: 'COP_UNEXP_1',
      }),
      db.doc(`companies/${cid}/comp_off_payouts/COP_UNEXP_1`).set({
        id: 'COP_UNEXP_1',
        companyId: cid,
        employeeId: 'EMP_D1',
        monthKey: '2026-07',
        creditIds: ['CO_UNEXP_1'],
        creditsPaidCount: 1,
        status: 'Generated',
      }),
    ]);

    const revExportedRes = await callHandler(compOffHandler, {
      method: 'POST',
      token: adm.idToken,
      body: {
        action: 'reverse_payout',
        payoutId: 'COP_EXP_1',
        reason: 'Attempted reversal after payroll export',
      },
    });
    assert.equal(revExportedRes.statusCode, 409, 'Exported Comp Off payout reversal must fail with HTTP 409');
    const expCreditSnap = await db.doc(`companies/${cid}/comp_off_ledger/CO_EXP_1`).get();
    assert.equal(expCreditSnap.data().status, 'Paid', 'Exported Comp Off credit must remain Paid');

    const revUnexportedRes = await callHandler(compOffHandler, {
      method: 'POST',
      token: adm.idToken,
      body: {
        action: 'reverse_payout',
        payoutId: 'COP_UNEXP_1',
        reason: 'Valid reversal before payroll export',
      },
    });
    assert.equal(revUnexportedRes.statusCode, 200, `Unexported reversal failed: ${JSON.stringify(revUnexportedRes.payload)}`);
    const unexpCreditSnap = await db.doc(`companies/${cid}/comp_off_ledger/CO_UNEXP_1`).get();
    assert.equal(unexpCreditSnap.data().status, 'Available');

    // ----------------------------------------------------------------
    // 8. Sandwich leave mutual exclusion on submission & approval
    // ----------------------------------------------------------------
    const leavePolicy = {
      companyId: cid,
      activeVersionId: 'v_lp_l5d',
      effectiveFrom: '2026-01-01',
      leaveYearType: 'jan_dec',
      leaveYearStartMonth: 1,
      leaveYearStartDay: 1,
      sandwichLeaveEnabled: true,
      probationPolicy: { enabled: false, probationDays: 90, restrictedCategoryCodes: [] },
      categories: [
        {
          code: 'CL',
          name: 'Casual Leave',
          isPaid: true,
          annualEntitlement: 12,
          allowHalfDay: true,
          allowBackdated: true,
          requiresApproval: true,
          accrualMode: 'annual_upfront',
          carryForward: { enabled: false, maxDays: 0 },
          encashment: { enabled: false, maxDays: 0 },
        },
      ],
    };
    await Promise.all([
      db.doc(`companies/${cid}/settings/leave_policy`).set(leavePolicy),
      db.doc(`companies/${cid}/leave_policy_versions/v_lp_l5d`).set(leavePolicy),
      db.doc(`companies/${cid}/leave_balances/EMP_D2`).set({
        employeeId: 'EMP_D2',
        companyId: cid,
        casualLeave: { available: 10, total: 12, used: 2 },
        leaveYearKey: '2026',
        balancesByCategory: {
          CL: {
            categoryCode: 'CL',
            leaveYearKey: '2026',
            available: 10,
            reserved: 0,
            used: 2,
            totalCredited: 12,
            lapsed: 0,
            encashed: 0,
            carriedForward: 0,
          },
        },
      }),
    ]);

    // 2026-08-14 (Fri) -> 2026-08-17 (Mon); Sunday 2026-08-16 is a sandwiched weekly-off with worked attendance
    await db.doc(`companies/${cid}/attendance/EMP_D2_2026-08-16`).set({
      id: 'EMP_D2_2026-08-16',
      companyId: cid,
      employeeId: 'EMP_D2',
      date: '2026-08-16',
      checkIn: '10:00 AM',
      checkOut: '04:00 PM',
      workingMinutes: 360,
      status: 'Present',
    });

    const sandwichSubmitRes = await callHandler(approvalsHandler, {
      method: 'POST',
      token: emp2.idToken,
      body: {
        action: 'submit_leave',
        leaveType: 'Casual Leave',
        fromDate: '2026-08-14',
        toDate: '2026-08-17',
        reason: 'Long weekend leave',
      },
    });
    assert.equal(sandwichSubmitRes.statusCode, 409, 'Sandwich leave submission must reject attendance on sandwiched Sunday');

    // Also test approval mutual-exclusion when an approved regularization is added on sandwiched Sunday 2026-08-23 (Fri 21 - Mon 24)
    await db.doc(`companies/${cid}/leave_requests/LR_SAND_1`).set({
      id: 'LR_SAND_1',
      companyId: cid,
      employeeId: 'EMP_D2',
      employeeName: 'Employee D2',
      leaveType: 'Casual Leave',
      categoryCode: 'CL',
      isPaid: true,
      policyVersionId: 'v_lp_l5d',
      leaveYearKey: '2026',
      fromDate: '2026-08-21',
      toDate: '2026-08-24',
      days: 4,
      approvedDates: ['2026-08-21', '2026-08-22', '2026-08-23', '2026-08-24'],
      status: 'Pending',
      reason: 'Sandwich test',
    });
    await db.doc(`companies/${cid}/regularization_requests/REG_SAND_SUN`).set({
      id: 'REG_SAND_SUN',
      companyId: cid,
      employeeId: 'EMP_D2',
      date: '2026-08-23',
      status: 'Approved',
      reason: 'Worked Sunday',
    });

    const sandwichApproveRes = await callHandler(approvalsHandler, {
      method: 'POST',
      token: mgr.idToken,
      body: {
        entity: 'leave',
        requestId: 'LR_SAND_1',
        decision: 'Approved',
      },
    });
    assert.equal(sandwichApproveRes.statusCode, 409, 'Sandwich leave approval must reject approved regularization on sandwiched Sunday');

    // ----------------------------------------------------------------
    // 11. Cross-company body.companyId rejection in main approval branch
    // ----------------------------------------------------------------
    const crossCoApproveRes = await callHandler(approvalsHandler, {
      method: 'POST',
      token: mgr.idToken,
      body: {
        companyId: otherCid,
        entity: 'leave',
        requestId: 'LR_SAND_1',
        decision: 'Approved',
      },
    });
    assert.equal(crossCoApproveRes.statusCode, 403, 'Mismatched body.companyId must return HTTP 403');

    // ----------------------------------------------------------------
    // 9. Billing access denial for administrative suspension vs billing_nonpayment
    // ----------------------------------------------------------------
    await db.doc(`companies/${cid}`).update({
      status: 'Suspended',
      suspensionReason: 'policy_violation',
    });
    const billingDeniedRes = await callHandler(companyBillingHandler, {
      method: 'GET',
      token: adm.idToken,
      query: { op: 'billing-overview' },
    });
    assert.equal(billingDeniedRes.statusCode, 403, 'Administratively suspended company must be denied billing portal access');

    await db.doc(`companies/${cid}`).update({
      status: 'Suspended',
      suspensionReason: 'billing_nonpayment',
    });
    const billingAllowedRes = await callHandler(companyBillingHandler, {
      method: 'GET',
      token: adm.idToken,
      query: { op: 'billing-overview' },
    });
    assert.equal(billingAllowedRes.statusCode, 200, 'billing_nonpayment suspension must still access billing portal');

    // ----------------------------------------------------------------
    // 10. Super Admin resetCompanyAdminPassword auth-lock & setCompanyStatus audit previousStatus
    // ----------------------------------------------------------------
    await db.doc(`companies/${cid}`).update({ status: 'Pending Payment' });
    const statusRes = await callHandler(saasHandler, {
      method: 'POST',
      token: superAdm.idToken,
      body: { action: 'suspend_company', companyId: cid, reason: 'Compliance audit' },
    });
    assert.equal(statusRes.statusCode, 200);
    assert.equal(statusRes.payload.company.previousStatus, 'Pending Payment');

    const resetRes = await callHandler(saasHandler, {
      method: 'POST',
      token: superAdm.idToken,
      body: { action: 'reset_company_admin_password', companyId: cid, adminEmployeeId: 'ADM_D1' },
    });
    assert.equal(resetRes.statusCode, 200, `Reset password failed: ${JSON.stringify(resetRes.payload)}`);
    assert.equal(resetRes.payload.mustChangePassword, true);
    const updatedAdmSnap = await db.doc(`companies/${cid}/employees/ADM_D1`).get();
    assert.equal(updatedAdmSnap.data().authVersion, 2);
  }
);
