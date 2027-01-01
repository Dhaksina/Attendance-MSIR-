import test from 'node:test';
import assert from 'node:assert/strict';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const { getAdminDb } = jiti('../api/_lib/firebaseAdmin.ts');
const { publishAttendancePolicyVersion } = jiti('../api/admin/_attendanceFoundation.ts');
const { processCompanyLeaveCredits } = jiti('../api/admin/_leaveCreditEngine.ts');
const settingsHandler = jiti('../api/admin/settings.ts').default;
const employeesHandler = jiti('../api/admin/employees.ts').default;
const approvalsHandler = jiti('../api/approvals/action.ts').default;

const hasIsolatedEmulator = Boolean(
  process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST
);

function createReq({ method = 'POST', url = '/', query = {}, body = {}, token = '' }) {
  return {
    method,
    url,
    query,
    body,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      'x-forwarded-for': '127.0.0.1',
    },
  };
}

function createMockRes() {
  const res = {
    statusCode: 200,
    body: null,
    headers: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    send(payload) {
      try {
        this.body = typeof payload === 'string' ? JSON.parse(payload) : payload;
      } catch {
        this.body = payload;
      }
      return this;
    },
    setHeader(k, v) {
      this.headers[k] = v;
    },
    end(payload) {
      if (payload !== undefined) this.send(payload);
      return this;
    },
  };
  return res;
}

async function getIdTokenForUid(uid) {
  const auth = getAdminAuth();
  const customToken = await auth.createCustomToken(uid);
  const resp = await fetch(
    `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake-api-key`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    }
  );
  const data = await resp.json();
  return data.idToken;
}

async function seedTenantUser(db, auth, { companyId, employeeId, role, fullName, managerEmployeeId = null, joiningDate = '2026-01-01' }) {
  const uid = `u_${companyId}_${employeeId}`;
  const email = `${employeeId.toLowerCase()}@${companyId.toLowerCase()}.invalid`;
  await auth.createUser({ uid, email, password: 'Password123!' });
  await auth.setCustomUserClaims(uid, {
    companyId,
    employeeId,
    role,
    mustChangePassword: false,
  });
  await db.doc(`sys_auth_directory/${companyId}__${employeeId}`).set({
    companyId,
    employeeId,
    role,
    status: 'Active',
    authUid: uid,
    internalAuthEmail: email,
  });
  await db.doc(`companies/${companyId}/employees/${employeeId}`).set({
    employeeId,
    companyId,
    fullName,
    role,
    status: 'Active',
    authUid: uid,
    joiningDate,
    ...(managerEmployeeId ? { managerEmployeeId } : {}),
  });
  return getIdTokenForUid(uid);
}

test(
  'Phase L1.1 Emulator: Leave submission, reservation, cancellation, approval, ledger reconciliation, credit preservation, probation, custom/half-day, non-IST & tenant isolation',
  { skip: !hasIsolatedEmulator },
  async () => {
    const db = getAdminDb();
    const auth = getAdminAuth();
    const coId = `L11_CO_${Date.now()}`;
    const otherCoId = `L11_OTHER_${Date.now()}`;

    await db.doc(`companies/${coId}`).set({ companyId: coId, name: 'L11 NY Co', status: 'Active' });
    await db.doc(`companies/${otherCoId}`).set({ companyId: otherCoId, name: 'Other Co', status: 'Active' });

    const admToken = await seedTenantUser(db, auth, {
      companyId: coId,
      employeeId: 'ADM1',
      role: 'admin',
      fullName: 'Admin One',
    });
    const mgrToken = await seedTenantUser(db, auth, {
      companyId: coId,
      employeeId: 'MGR1',
      role: 'manager',
      fullName: 'Manager One',
    });
    const otherAdmToken = await seedTenantUser(db, auth, {
      companyId: otherCoId,
      employeeId: 'ADM2',
      role: 'admin',
      fullName: 'Other Admin',
    });

    // Publish non-IST attendance policy (America/New_York)
    await publishAttendancePolicyVersion(db, {
      companyId: coId,
      actorEmployeeId: 'ADM1',
      actorRole: 'Company Admin',
      input: {
        effectiveFrom: '2026-01-01',
        timezone: 'America/New_York',
        attendanceCycleStartDay: 1,
        weeklyOffDays: [0, 6],
        holidays: [],
        defaultShiftId: 'NY_DAY',
        shifts: [
          {
            shiftId: 'NY_DAY',
            code: 'NY_DAY',
            name: 'NY Day',
            startTime: '09:00',
            endTime: '17:30',
            isOvernight: false,
            maxShiftDurationMinutes: 720,
            gracePeriodMinutes: 15,
            workingHourThresholds: { enabled: true, fullDayMinMinutes: 420, halfDayMinMinutes: 210 },
            breakPolicy: { mode: 'punch_tracked', unpaidBreakMinutes: 0, minShiftMinutesForBreak: 0, maxBreaksPerShift: 2 },
            overtimePolicy: { enabled: true, minOvertimeMinutes: 30, roundingMinutes: 15, maxDailyOvertimeMinutes: 120, requiresApproval: true },
          },
        ],
        absenceProcessingDelayMinutes: 30,
        geofencePolicy: {
          officeLatitude: 40.7128,
          officeLongitude: -74.006,
          officeAddress: 'NYC',
          geofenceRadiusMeters: 500,
          maxGpsAccuracyMeters: 200,
          enforceOfficeGeofence: true,
          allowRestrictedFieldWork: false,
          defaultAllowedLocationModes: ['Office'],
        },
        earlyDeparturePolicy: { enabled: true, mode: 'flag_only', toleranceMinutes: 10 },
        latePolicy: { countTowardsReporting: true },
        changeReason: 'L1.1 NY attendance policy',
      },
    });

    // Publish B5.2 Leave Policy with CL, SL, and custom category STUDY
    const polRes = createMockRes();
    await settingsHandler(
      createReq({
        method: 'POST',
        url: '/api/admin/settings?op=leave-policy',
        query: { op: 'leave-policy' },
        token: admToken,
        body: {
          effectiveFrom: '2026-01-01',
          leaveYearType: 'apr_mar',
          leaveYearStartMonth: 4,
          leaveYearStartDay: 1,
          sandwichLeaveEnabled: false,
          changeReason: 'L1.1 policy',
          probationPolicy: {
            enabled: true,
            durationMonths: 6,
            blockPaidLeaveDuringProbation: true,
            roundingUnit: 0.5,
            roundingMode: 'half_up',
          },
          resignationPolicy: {
            settlementEnabled: true,
            excludeUnearnedAdvanceFromSettlement: true,
            flagExcessUsedForPayrollReview: true,
            requireAdminApproval: true,
          },
          categories: [
            {
              code: 'CL',
              name: 'Casual Leave',
              enabled: true,
              isPaid: true,
              annualEntitlement: 8,
              creditFrequency: 'quarterly',
              creditTiming: 'cycle_start',
              allocationFrequency: 'quarterly',
              carryForwardEnabled: false,
              maxCarryForwardDays: 0,
              carryForwardExpiryDays: 0,
              maxCarryForwardHops: 0,
              excessExpires: false,
              encashable: true,
              allocationPriority: ['encash', 'expire', 'carry_forward'],
            },
            {
              code: 'SL',
              name: 'Sick Leave',
              enabled: true,
              isPaid: true,
              annualEntitlement: 8,
              creditFrequency: 'quarterly',
              creditTiming: 'cycle_start',
              allocationFrequency: 'quarterly',
              carryForwardEnabled: false,
              maxCarryForwardDays: 0,
              carryForwardExpiryDays: 0,
              maxCarryForwardHops: 0,
              excessExpires: false,
              encashable: true,
              allocationPriority: ['encash', 'expire', 'carry_forward'],
            },
            {
              code: 'STUDY',
              name: 'Study Leave',
              enabled: true,
              isPaid: true,
              annualEntitlement: 4,
              creditFrequency: 'quarterly',
              creditTiming: 'cycle_start',
              allocationFrequency: 'quarterly',
              carryForwardEnabled: false,
              maxCarryForwardDays: 0,
              carryForwardExpiryDays: 0,
              maxCarryForwardHops: 0,
              excessExpires: false,
              encashable: false,
              allocationPriority: ['expire', 'carry_forward', 'encash'],
            },
          ],
        },
      }),
      polRes
    );
    assert.equal(polRes.statusCode, 200, JSON.stringify(polRes.body));

    // 1. Create confirmed employee via employeesHandler -> initialized from active policy (0 available, NOT 12/8/18)
    const createEmpRes = createMockRes();
    await employeesHandler(
      createReq({
        method: 'POST',
        url: '/api/admin/employees',
        token: admToken,
        body: {
          action: 'create',
          payload: {
            employeeId: 'EMPCONF1',
            fullName: 'Confirmed Employee',
            designation: 'Engineer',
            department: 'Eng',
            role: 'employee',
            joiningDate: '2025-01-01',
            managerEmployeeId: 'MGR1',
          },
        },
      }),
      createEmpRes
    );
    assert.equal(createEmpRes.statusCode, 201, JSON.stringify(createEmpRes.body));
    const initBalSnap = await db.doc(`companies/${coId}/leave_balances/EMPCONF1`).get();
    assert.equal(initBalSnap.exists, true);
    assert.equal(initBalSnap.data().casualLeave.available, 0);
    assert.equal(initBalSnap.data().categories.STUDY.available, 0);

    // Also create probation employee (joined 2026-10-01 -> still on 6-month probation on 2026-12-28)
    const createProbRes = createMockRes();
    await employeesHandler(
      createReq({
        method: 'POST',
        url: '/api/admin/employees',
        token: admToken,
        body: {
          action: 'create',
          payload: {
            employeeId: 'EMPPROB1',
            fullName: 'Probation Employee',
            designation: 'Trainee',
            department: 'Eng',
            role: 'employee',
            joiningDate: '2026-10-01',
            managerEmployeeId: 'MGR1',
          },
        },
      }),
      createProbRes
    );
    assert.equal(createProbRes.statusCode, 201, JSON.stringify(createProbRes.body));

    // Run quarterly credits for 2026-10-05 (Q3 FY2026-27: Oct-Dec)
    const credRun1 = await processCompanyLeaveCredits({
      companyId: coId,
      targetDate: '2026-10-05',
      runType: 'manual',
      executedBy: 'ADM1',
      actorRole: 'admin',
    });
    assert.equal(credRun1.status, 'completed');

    const postCredBal = (await db.doc(`companies/${coId}/leave_balances/EMPCONF1`).get()).data();
    assert.equal(postCredBal.categories.CL.available, 8);
    assert.equal(postCredBal.categories.SL.available, 8);
    assert.equal(postCredBal.categories.STUDY.available, 4);

    const empConfUid = (await db.doc(`companies/${coId}/employees/EMPCONF1`).get()).data().authUid;
    const empProbUid = (await db.doc(`companies/${coId}/employees/EMPPROB1`).get()).data().authUid;
    const empConfToken = await getIdTokenForUid(empConfUid);
    const empProbToken = await getIdTokenForUid(empProbUid);

    // 2. Probation employee blocked from paid leave, allowed LOP
    const probPaidRes = createMockRes();
    await approvalsHandler(
      createReq({
        url: '/api/approvals/action',
        token: empProbToken,
        body: {
          action: 'submit_leave',
          leaveType: 'Casual Leave',
          fromDate: '2026-12-28',
          toDate: '2026-12-28',
          reason: 'Paid during probation',
        },
      }),
      probPaidRes
    );
    assert.equal(probPaidRes.statusCode, 400);
    assert.match(probPaidRes.body.error, /probation/i);

    const probLopRes = createMockRes();
    await approvalsHandler(
      createReq({
        url: '/api/approvals/action',
        token: empProbToken,
        body: {
          action: 'submit_leave',
          leaveType: 'Unpaid Leave (LOP)',
          fromDate: '2026-12-28',
          toDate: '2026-12-28',
          reason: 'LOP during probation',
        },
      }),
      probLopRes
    );
    assert.equal(probLopRes.statusCode, 200, JSON.stringify(probLopRes.body));

    // 3. Submit custom category leave (STUDY) -> reserves 1 day -> cancel restores 1 day
    const subStudy = createMockRes();
    await approvalsHandler(
      createReq({
        url: '/api/approvals/action',
        token: empConfToken,
        body: {
          action: 'submit_leave',
          categoryCode: 'STUDY',
          leaveType: 'Study Leave',
          fromDate: '2026-12-29',
          toDate: '2026-12-29',
          reason: 'Certification exam',
        },
      }),
      subStudy
    );
    assert.equal(subStudy.statusCode, 200, JSON.stringify(subStudy.body));
    const studyReqId = subStudy.body.request.id;

    let balAfterRes = (await db.doc(`companies/${coId}/leave_balances/EMPCONF1`).get()).data();
    assert.equal(balAfterRes.categories.STUDY.pendingReserved, 1);
    assert.equal(balAfterRes.categories.STUDY.available, 3);

    const cancelRes = createMockRes();
    await approvalsHandler(
      createReq({
        url: '/api/approvals/action',
        token: empConfToken,
        body: { action: 'cancel_leave', requestId: studyReqId },
      }),
      cancelRes
    );
    assert.equal(cancelRes.statusCode, 200, JSON.stringify(cancelRes.body));

    let balAfterCancel = (await db.doc(`companies/${coId}/leave_balances/EMPCONF1`).get()).data();
    assert.equal(balAfterCancel.categories.STUDY.pendingReserved, 0);
    assert.equal(balAfterCancel.categories.STUDY.available, 4);

    // 4. Submit half-day Sick Leave (0.5d) -> Manager approves -> LEAVE_USAGE -> SL becomes 1.5 avail, 0.5 used
    const subHalfSl = createMockRes();
    await approvalsHandler(
      createReq({
        url: '/api/approvals/action',
        token: empConfToken,
        body: {
          action: 'submit_leave',
          categoryCode: 'SL',
          leaveType: 'Sick Leave (Half Day)',
          days: 0.5,
          fromDate: '2026-12-30',
          toDate: '2026-12-30',
          reason: 'Dental appointment',
        },
      }),
      subHalfSl
    );
    assert.equal(subHalfSl.statusCode, 200, JSON.stringify(subHalfSl.body));
    const halfSlReqId = subHalfSl.body.request.id;

    // Cross-tenant Admin approval blocked (403/404)
    const crossTenantApp = createMockRes();
    await approvalsHandler(
      createReq({
        url: '/api/approvals/action',
        token: otherAdmToken,
        body: { entity: 'leave', requestId: halfSlReqId, decision: 'Approved' },
      }),
      crossTenantApp
    );
    assert.equal(crossTenantApp.statusCode, 404);

    // Manager approves half-day SL
    const appRes = createMockRes();
    await approvalsHandler(
      createReq({
        url: '/api/approvals/action',
        token: mgrToken,
        body: { entity: 'leave', requestId: halfSlReqId, decision: 'Approved', remarks: 'Approved' },
      }),
      appRes
    );
    assert.equal(appRes.statusCode, 200, JSON.stringify(appRes.body));

    // Duplicate approval prevented (409)
    const dupAppRes = createMockRes();
    await approvalsHandler(
      createReq({
        url: '/api/approvals/action',
        token: mgrToken,
        body: { entity: 'leave', requestId: halfSlReqId, decision: 'Approved' },
      }),
      dupAppRes
    );
    assert.equal(dupAppRes.statusCode, 409);

    const balAfterUse = (await db.doc(`companies/${coId}/leave_balances/EMPCONF1`).get()).data();
    assert.equal(balAfterUse.categories.SL.used, 0.5);
    assert.equal(balAfterUse.categories.SL.pendingReserved, 0);
    assert.equal(balAfterUse.categories.SL.available, 7.5);
    assert.equal(balAfterUse.sickLeave.used, 0.5);
    assert.equal(balAfterUse.sickLeave.available, 7.5);
    // CL was untouched by half-day SL
    assert.equal(balAfterUse.categories.CL.available, 8);

    // 5. Subsequent credit run (Q4 FY2026-27 on 2027-01-05) preserves the 0.5 SL deduction!
    const credRun2 = await processCompanyLeaveCredits({
      companyId: coId,
      targetDate: '2027-01-05',
      runType: 'manual',
      executedBy: 'ADM1',
      actorRole: 'admin',
    });
    assert.equal(credRun2.status, 'completed');

    const balAfterQ4 = (await db.doc(`companies/${coId}/leave_balances/EMPCONF1`).get()).data();
    assert.equal(balAfterQ4.categories.SL.creditedTotal, 10); // 8 + 2
    assert.equal(balAfterQ4.categories.SL.used, 0.5); // preserved!
    assert.equal(balAfterQ4.categories.SL.available, 9.5); // 10 - 0.5
    assert.equal(balAfterQ4.sickLeave.available, 9.5);
    assert.equal(balAfterQ4.sickLeave.used, 0.5);
  }
);
