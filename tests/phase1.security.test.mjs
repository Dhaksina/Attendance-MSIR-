import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import { initializeApp as initAdminApp, getApps } from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import { getFirestore as getAdminDb } from 'firebase-admin/firestore';

import jitiFactory from 'jiti';

const PROJECT_ID = 'attendancemsir';
const jiti = jitiFactory(import.meta.url, { interopDefault: true });

const unwrapDefault = (m) => (m && typeof m === 'object' && 'default' in m ? m.default : m);

// Matches DEFAULT_WEEKLY_OFFS ([0, 6]) and DEFAULT_HOLIDAYS_SET in api/approvals/action.ts
const DEFAULT_TEST_HOLIDAYS = new Set([
  '2026-01-01', '2026-01-15', '2026-01-26', '2026-03-04', '2026-04-03',
  '2026-04-14', '2026-05-01', '2026-08-15', '2026-09-17', '2026-10-02',
  '2026-10-20', '2026-11-08', '2026-12-25',
  '2027-01-01', '2027-01-15', '2027-01-26', '2027-03-22', '2027-03-26',
  '2027-04-14', '2027-05-01', '2027-08-15', '2027-10-02', '2027-10-10',
  '2027-10-29', '2027-12-25',
]);

function getFutureWorkingDayIst(startIso, minOffsetDays = 1) {
  let d;
  if (startIso) {
    const [y, m, day] = startIso.split('-').map(Number);
    d = new Date(Date.UTC(y, m - 1, day + minOffsetDays));
  } else {
    const istNow = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
    d = new Date(Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate() + minOffsetDays));
  }
  while (true) {
    const dow = d.getUTCDay();
    const iso = d.toISOString().slice(0, 10);
    if (dow !== 0 && dow !== 6 && !DEFAULT_TEST_HOLIDAYS.has(iso)) {
      return iso;
    }
    d.setUTCDate(d.getUTCDate() + 1);
  }
}
const FUTURE_LEAVE_DATE_1 = getFutureWorkingDayIst(null, 1);
const FUTURE_LEAVE_DATE_2 = getFutureWorkingDayIst(FUTURE_LEAVE_DATE_1, 1);
const loginHandler = unwrapDefault(jiti('../api/auth/login.ts'));
const adminEmpHandler = unwrapDefault(jiti('../api/admin/employees.ts'));
const adminSettingsHandler = unwrapDefault(jiti('../api/admin/settings.ts'));
const profileUpdateHandler = unwrapDefault(jiti('../api/auth/_profileUpdate.ts'));
const punchHandler = unwrapDefault(jiti('../api/attendance/punch.ts'));
const approvalHandler = unwrapDefault(jiti('../api/approvals/action.ts'));
const changePwdHandler = unwrapDefault(jiti('../api/auth/_changePassword.ts'));

function createMockRes() {
  const res = {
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
  return res;
}

async function callApi(handler, { method = 'POST', body = {}, token = null, ip = '127.0.0.1' }) {
  const req = {
    method,
    body,
    headers: token ? { authorization: `Bearer ${token}`, 'x-forwarded-for': ip } : { 'x-forwarded-for': ip },
    socket: { remoteAddress: ip },
  };
  const res = createMockRes();
  await handler(req, res);
  return res;
}

async function exchangeCustomTokenForIdToken(customToken) {
  const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  const r = await fetch(
    `http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=emulator-key`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    }
  );
  const data = await r.json();
  if (!r.ok) throw new Error(`Custom token exchange failed: ${JSON.stringify(data)}`);
  return data.idToken;
}

let testEnv;

test('Phase 1 Security Rules, ID Auth, Tenant Isolation & Backend AuthZ Suite', async (t) => {
  const fsHostPort = (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080').split(':');
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: fs.readFileSync('firestore.rules', 'utf8'),
      host: fsHostPort[0],
      port: Number(fsHostPort[1] || 8080),
    },
  });

  if (getApps().length === 0) {
    initAdminApp({ projectId: PROJECT_ID });
  }
  const adminDb = getAdminDb();
  const adminAuth = getAdminAuth();

  await testEnv.clearFirestore();

  // Helper to provision clean test company + admin
  async function seedCompanyAdmin(companyId, adminPass) {
    const authUser = await adminAuth.createUser({
      email: `u.${companyId.toLowerCase()}.admin@auth.atenhr.invalid`,
      password: adminPass,
      displayName: `${companyId} Admin`,
    });
    const claims = { companyId, employeeId: 'ADMIN', role: 'admin', authVersion: 1 };
    await adminAuth.setCustomUserClaims(authUser.uid, claims);

    await adminDb.doc(`companies/${companyId}`).set({
      companyId,
      companyCode: companyId,
      companyName: `${companyId} Corp`,
      packageType: 'HRMS Standard',
      claimsEnabled: false,
      status: 'Active',
    });
    await adminDb.doc(`companies/${companyId}/settings/attendance`).set({
      graceCutoffMinutes: 9 * 60 + 10,
      officeLatitude: 12.9516,
      officeLongitude: 80.141,
      geofenceRadiusMeters: 2000,
    });
    await adminDb.doc(`sys_auth_directory/${companyId}__ADMIN`).set({
      companyId,
      loginId: 'ADMIN',
      employeeId: 'ADMIN',
      authUid: authUser.uid,
      internalAuthEmail: `u.${companyId.toLowerCase()}.admin@auth.atenhr.invalid`,
      role: 'admin',
      authVersion: 1,
      mustChangePassword: false,
    });
    await adminDb.doc(`companies/${companyId}/employees/ADMIN`).set({
      id: 'ADMIN',
      companyId,
      employeeId: 'ADMIN',
      authUid: authUser.uid,
      role: 'admin',
      fullName: `${companyId} Administrator`,
      status: 'Active',
      managerEmployeeId: null,
      geofenceEnabled: false,
      mustChangePassword: false,
    });
    await adminDb.doc(`employees/LEGACY_TEST`).set({ employeeId: 'LEGACY', password: 'leak' });
    return authUser;
  }

  const msirAdminAuth = await seedCompanyAdmin('MSIR', 'AdminStrong#1');
  const compBAdminAuth = await seedCompanyAdmin('COMPB', 'AdminCompB#1');

  let msirAdminIdToken;
  let mgr41009Token;
  let emp41001Token;
  let emp41005Token;
  let mgr41009Uid;
  let emp41001Uid;
  let emp41005Uid;
  let empInactiveUid;

  await t.test('AUTH-02: Company Admin logs in with ID "admin" + Password (no email), receives customToken without email leak', async () => {
    const res = await callApi(loginHandler, {
      body: { companyCode: 'MSIR', loginId: 'admin', password: 'AdminStrong#1' },
      ip: '10.0.0.1',
    });
    assert.equal(res.statusCode, 200);
    assert.ok(res.body.customToken);
    assert.equal(JSON.stringify(res.body).includes('@auth.atenhr.invalid'), false);
    msirAdminIdToken = await exchangeCustomTokenForIdToken(res.body.customToken);
  });

  await t.test('Onboarding: Admin creates Manager EMP41009, Assigned Emp EMP41001, Unassigned Emp EMP41005, and Inactive Emp EMP41034', async () => {
    const rMgr = await callApi(adminEmpHandler, {
      token: msirAdminIdToken,
      body: {
        action: 'create',
        payload: {
          employeeId: 'EMP41009',
          fullName: 'Karthick K',
          role: 'manager',
          department: 'Operations',
          initialPassword: 'MgrPass#2026',
        },
      },
    });
    assert.equal(rMgr.statusCode, 201);
    assert.equal(rMgr.body.employee.password, undefined);
    mgr41009Uid = rMgr.body.employee.authUid;

    const rE1 = await callApi(adminEmpHandler, {
      token: msirAdminIdToken,
      body: {
        action: 'create',
        payload: {
          employeeId: 'EMP41001',
          fullName: 'Ajeeth Kumar',
          role: 'employee',
          managerEmployeeId: 'EMP41009',
          geofenceEnabled: true,
          initialPassword: 'EmpOne#2026',
        },
      },
    });
    assert.equal(rE1.statusCode, 201);
    emp41001Uid = rE1.body.employee.authUid;

    const rE2 = await callApi(adminEmpHandler, {
      token: msirAdminIdToken,
      body: {
        action: 'create',
        payload: {
          employeeId: 'EMP41005',
          fullName: 'Sangeetha',
          role: 'employee',
          managerEmployeeId: null,
          geofenceEnabled: false,
          initialPassword: 'EmpFive#2026',
        },
      },
    });
    assert.equal(rE2.statusCode, 201);
    emp41005Uid = rE2.body.employee.authUid;

    const rInact = await callApi(adminEmpHandler, {
      token: msirAdminIdToken,
      body: {
        action: 'create',
        payload: {
          employeeId: 'EMP41034',
          fullName: 'Nandhitha',
          role: 'employee',
          status: 'Inactive',
          initialPassword: 'EmpInact#2026',
        },
      },
    });
    assert.equal(rInact.statusCode, 201);
    empInactiveUid = rInact.body.employee.authUid;
  });

  await t.test('AUTH-01 & SEC-T08: Employee logs in via Employee ID + Password, wrong/inactive credentials return identical 401 & rate-limit blocks brute force', async () => {
    const loginMgr = await callApi(loginHandler, {
      body: { companyCode: 'MSIR', loginId: 'EMP41009', password: 'MgrPass#2026' },
      ip: '10.0.0.2',
    });
    assert.equal(loginMgr.statusCode, 200);
    mgr41009Token = await exchangeCustomTokenForIdToken(loginMgr.body.customToken);

    const loginE1 = await callApi(loginHandler, {
      body: { companyCode: 'MSIR', loginId: 'EMP41001', password: 'EmpOne#2026' },
      ip: '10.0.0.3',
    });
    assert.equal(loginE1.statusCode, 200);
    emp41001Token = await exchangeCustomTokenForIdToken(loginE1.body.customToken);

    const loginE2 = await callApi(loginHandler, {
      body: { companyCode: 'MSIR', loginId: 'EMP41005', password: 'EmpFive#2026' },
      ip: '10.0.0.4',
    });
    assert.equal(loginE2.statusCode, 200);
    emp41005Token = await exchangeCustomTokenForIdToken(loginE2.body.customToken);

    // Anti-enumeration: non-existent ID, wrong password, Inactive account return identical 401 body
    const badId = await callApi(loginHandler, {
      body: { companyCode: 'MSIR', loginId: 'NOPE999', password: 'wrong' },
      ip: '10.0.0.5',
    });
    const badPwd = await callApi(loginHandler, {
      body: { companyCode: 'MSIR', loginId: 'EMP41001', password: 'wrong' },
      ip: '10.0.0.6',
    });
    const inactiveRes = await callApi(loginHandler, {
      body: { companyCode: 'MSIR', loginId: 'EMP41034', password: 'EmpInact#2026' },
      ip: '10.0.0.7',
    });
    assert.equal(badId.statusCode, 401);
    assert.equal(badPwd.statusCode, 401);
    assert.equal(inactiveRes.statusCode, 401);
    assert.deepEqual(badId.body, inactiveRes.body);

    // Trigger rate-limit after 5 failed attempts on EMP41005
    for (let i = 0; i < 5; i++) {
      await callApi(loginHandler, {
        body: { companyCode: 'MSIR', loginId: 'EMP41005', password: 'bad' },
        ip: `10.0.1.${i}`,
      });
    }
    const lockedOut = await callApi(loginHandler, {
      body: { companyCode: 'MSIR', loginId: 'EMP41005', password: 'EmpFive#2026' },
      ip: '10.0.1.99',
    });
    assert.equal(lockedOut.statusCode, 429);
  });

  await t.test('SEC-T01: Unauthenticated access denied across all Firestore paths', async () => {
    const anonDb = testEnv.unauthenticatedContext().firestore();
    await assertFails(getDocs(collection(anonDb, 'employees')));
    await assertFails(getDoc(doc(anonDb, 'sys_auth_directory/MSIR__ADMIN')));
    await assertFails(getDocs(collection(anonDb, 'companies/MSIR/employees')));
    await assertFails(getDocs(collection(anonDb, 'companies/MSIR/attendance')));
    await assertFails(setDoc(doc(anonDb, 'companies/MSIR/employees/HACK'), { role: 'admin' }));
  });

  let createdLeaveId;
  await t.test('SEC-T02 & SEC-T07: Employee self-only isolation, direct attendance tampering blocked, no role escalation', async () => {
    const emp1Db = testEnv.authenticatedContext(emp41001Uid, {
      companyId: 'MSIR',
      employeeId: 'EMP41001',
      role: 'employee',
      authVersion: 1,
    }).firestore();

    // Can read own profile, cannot read EMP41005
    await assertSucceeds(getDoc(doc(emp1Db, 'companies/MSIR/employees/EMP41001')));
    await assertFails(getDoc(doc(emp1Db, 'companies/MSIR/employees/EMP41005')));

    // Direct client writes to employees/settings blocked (Phase 1A lock -> use /api/profile/update & /api/admin/employees)
    await assertFails(updateDoc(doc(emp1Db, 'companies/MSIR/employees/EMP41001'), { role: 'admin' }));
    await assertFails(updateDoc(doc(emp1Db, 'companies/MSIR/employees/EMP41001'), { geofenceEnabled: false }));
    await assertFails(updateDoc(doc(emp1Db, 'companies/MSIR/employees/EMP41001'), { managerEmployeeId: 'EMP41005' }));
    await assertFails(updateDoc(doc(emp1Db, 'companies/MSIR/employees/EMP41001'), { phone: '+91 99999 11111' }));
    await assertFails(setDoc(doc(emp1Db, 'companies/MSIR/settings/attendance'), { gracePeriodMinutes: 999 }));

    // Direct attendance write blocked (SEC-T07)
    await assertFails(
      setDoc(doc(emp1Db, 'companies/MSIR/attendance/EMP41001_2026-12-12'), {
        companyId: 'MSIR',
        employeeId: 'EMP41001',
        date: '2026-12-12',
        status: 'Present',
      })
    );

    // Server punch outside 2km geofence blocked for EMP41001, inside HQ allowed
    const outsidePunch = await callApi(punchHandler, {
      token: emp41001Token,
      body: {
        action: 'check-in',
        location: { latitude: 12.9815, longitude: 79.9723, locationType: 'Office' },
      },
    });
    assert.equal(outsidePunch.statusCode, 403);

    const validPunch = await callApi(punchHandler, {
      token: emp41001Token,
      body: {
        action: 'check-in',
        location: { latitude: 12.9516, longitude: 80.141, locationType: 'Office' },
      },
    });
    assert.equal(validPunch.statusCode, 200);

    // D5: Direct client Firestore writes to leave_requests & regularization_requests are locked; submission routes via verified backend API
    await assertFails(
      setDoc(doc(emp1Db, 'companies/MSIR/leave_requests/LR-E1-CLIENT'), {
        id: 'LR-E1-CLIENT',
        companyId: 'MSIR',
        employeeId: 'EMP41001',
        leaveType: 'Casual Leave',
        fromDate: FUTURE_LEAVE_DATE_1,
        toDate: FUTURE_LEAVE_DATE_1,
        days: 1,
        reason: 'Personal',
        status: 'Pending',
        appliedDate: '2026-12-12',
      })
    );
    const submitLeaveRes = await callApi(approvalHandler, {
      token: emp41001Token,
      body: {
        action: 'submit_leave',
        category: 'Leave',
        leaveType: 'Casual Leave',
        fromDate: FUTURE_LEAVE_DATE_1,
        toDate: FUTURE_LEAVE_DATE_1,
        reason: 'Personal',
      },
    });
    assert.equal(submitLeaveRes.statusCode, 200);
    createdLeaveId = submitLeaveRes.body.request.id;
    await assertFails(updateDoc(doc(emp1Db, `companies/MSIR/leave_requests/${createdLeaveId}`), { status: 'Approved' }));
  });

  await t.test('SEC-T03, SEC-T04 & SEC-T10: Manager assigned-only access, Admin access denied to Manager, self-approval blocked', async () => {
    const mgrDb = testEnv.authenticatedContext(mgr41009Uid, {
      companyId: 'MSIR',
      employeeId: 'EMP41009',
      role: 'manager',
      authVersion: 1,
    }).firestore();

    // Manager can read EMP41001 (assigned) and scoped query, CANNOT read unassigned EMP41005
    await assertSucceeds(getDoc(doc(mgrDb, 'companies/MSIR/employees/EMP41001')));
    await assertSucceeds(
      getDocs(query(collection(mgrDb, 'companies/MSIR/employees'), where('managerEmployeeId', '==', 'EMP41009')))
    );
    await assertFails(getDoc(doc(mgrDb, 'companies/MSIR/employees/EMP41005')));
    await assertFails(getDocs(collection(mgrDb, 'companies/MSIR/employees')));

    // Manager cannot approve own leave or unassigned employee leave, or access Admin APIs (SEC-T04, SEC-T10)
    await adminDb.doc('companies/MSIR/leave_requests/LR-MGR-SELF').set({
      id: 'LR-MGR-SELF',
      companyId: 'MSIR',
      employeeId: 'EMP41009',
      status: 'Pending',
      leaveType: 'Casual Leave',
      fromDate: FUTURE_LEAVE_DATE_2,
      toDate: FUTURE_LEAVE_DATE_2,
      days: 1,
    });
    await adminDb.doc('companies/MSIR/leave_requests/LR-E5-UNASSIGNED').set({
      id: 'LR-E5-UNASSIGNED',
      companyId: 'MSIR',
      employeeId: 'EMP41005',
      status: 'Pending',
      leaveType: 'Casual Leave',
      fromDate: FUTURE_LEAVE_DATE_2,
      toDate: FUTURE_LEAVE_DATE_2,
      days: 1,
    });

    const selfApp = await callApi(approvalHandler, {
      token: mgr41009Token,
      body: { entity: 'leave', requestId: 'LR-MGR-SELF', decision: 'Approved' },
    });
    assert.equal(selfApp.statusCode, 403);

    const unassignedApp = await callApi(approvalHandler, {
      token: mgr41009Token,
      body: { entity: 'leave', requestId: 'LR-E5-UNASSIGNED', decision: 'Approved' },
    });
    assert.equal(unassignedApp.statusCode, 403);

    const assignedApp = await callApi(approvalHandler, {
      token: mgr41009Token,
      body: { entity: 'leave', requestId: createdLeaveId, decision: 'Approved', remarks: 'Approved by manager' },
    });
    assert.equal(assignedApp.statusCode, 200);

    const mgrCallAdminApi = await callApi(adminEmpHandler, {
      token: mgr41009Token,
      body: { action: 'create', payload: { employeeId: 'EMP999', fullName: 'Hack' } },
    });
    assert.equal(mgrCallAdminApi.statusCode, 403);
  });

  await t.test('SEC-T09 & Entitlement Lock: Company Admin cannot access another company OR upgrade own packageType/claimsEnabled', async () => {
    const msirAdminDb = testEnv.authenticatedContext(msirAdminAuth.uid, {
      companyId: 'MSIR',
      employeeId: 'ADMIN',
      role: 'admin',
    }).firestore();
    const compBAdminDb = testEnv.authenticatedContext(compBAdminAuth.uid, {
      companyId: 'COMPB',
      employeeId: 'ADMIN',
      role: 'admin',
    }).firestore();

    // MSIR Admin CANNOT upgrade packageType or claimsEnabled
    await assertFails(
      updateDoc(doc(msirAdminDb, 'companies/MSIR'), {
        packageType: 'HRMS + Claims',
        claimsEnabled: true,
      })
    );

    // COMPB Admin CANNOT read MSIR employees or MSIR company
    await assertFails(getDoc(doc(compBAdminDb, 'companies/MSIR')));
    await assertFails(getDocs(collection(compBAdminDb, 'companies/MSIR/employees')));
    await assertFails(getDocs(collection(compBAdminDb, 'companies/MSIR/attendance')));
  });

  await t.test('SEC-T06: Inactive user & deactivated token rejected immediately', async () => {
    const inactDb = testEnv.authenticatedContext(empInactiveUid, {
      companyId: 'MSIR',
      employeeId: 'EMP41034',
      role: 'employee',
    }).firestore();
    await assertFails(getDoc(doc(inactDb, 'companies/MSIR/employees/EMP41034')));

    // Now deactivate EMP41001 and verify API immediately rejects existing token
    const deactRes = await callApi(adminEmpHandler, {
      token: msirAdminIdToken,
      body: { action: 'set_status', payload: { employeeId: 'EMP41001', status: 'Inactive' } },
    });
    assert.equal(deactRes.statusCode, 200);

    const postDeactPunch = await callApi(punchHandler, {
      token: emp41001Token,
      body: {
        action: 'check-out',
        location: { latitude: 12.9516, longitude: 80.141, locationType: 'Office' },
      },
    });
    assert.ok(postDeactPunch.statusCode === 401 || postDeactPunch.statusCode === 403);
  });

  await t.test('Password Rotation API works cleanly without exposing internal email', async () => {
    const rotRes = await callApi(changePwdHandler, {
      token: mgr41009Token,
      body: { currentPassword: 'MgrPass#2026', newPassword: 'MgrRotated#2026!' },
    });
    assert.equal(rotRes.statusCode, 200);
    assert.ok(rotRes.body.customToken);

    // Phase 1A: Stale authVersion token rejected by firestore.rules; updated authVersion allowed
    const staleMgrDb = testEnv.authenticatedContext(mgr41009Uid, {
      companyId: 'MSIR',
      employeeId: 'EMP41009',
      role: 'manager',
      authVersion: 1,
    }).firestore();
    await assertFails(getDoc(doc(staleMgrDb, 'companies/MSIR/employees/EMP41009')));

    const freshMgrDb = testEnv.authenticatedContext(mgr41009Uid, {
      companyId: 'MSIR',
      employeeId: 'EMP41009',
      role: 'manager',
      authVersion: 2,
    }).firestore();
    await assertSucceeds(getDoc(doc(freshMgrDb, 'companies/MSIR/employees/EMP41009')));
  });

  await t.test('Phase 1A: Dedicated Profile Update API & Admin Attendance Settings API + Firestore rules lockdown', async () => {
    const adminDbClient = testEnv.authenticatedContext(
      (await adminDb.doc('companies/MSIR/employees/ADMIN').get()).data().authUid,
      { companyId: 'MSIR', employeeId: 'ADMIN', role: 'admin', authVersion: 1 }
    ).firestore();

    // Direct client writes to employees and settings blocked even for Admin
    await assertFails(updateDoc(doc(adminDbClient, 'companies/MSIR/employees/EMP41005'), { phone: '+91 88888 00000' }));
    await assertFails(setDoc(doc(adminDbClient, 'companies/MSIR/settings/attendance'), { gracePeriodMinutes: 99 }));

    // Dedicated /api/profile/update succeeds for Employee, Manager, Admin (separate from password change)
    const rEmpProf = await callApi(profileUpdateHandler, {
      token: emp41005Token,
      body: {
        phone: '+91 98400 12345',
        email: 'sangeetha.msir@example.com',
        avatarUrl: 'https://firebasestorage.googleapis.com/v0/b/attendancemsir.firebasestorage.app/o/avatar.png',
      },
    });
    assert.equal(rEmpProf.statusCode, 200);
    assert.equal(rEmpProf.body.profile.phone, '+91 98400 12345');

    // Rejects cross-employee, privileged fields, password fields, bad email, and unsafe URLs
    const rCrossEmp = await callApi(profileUpdateHandler, {
      token: emp41005Token,
      body: { employeeId: 'EMP41009', phone: '+91 98400 99999' },
    });
    assert.equal(rCrossEmp.statusCode, 403);

    const rPrivField = await callApi(profileUpdateHandler, {
      token: emp41005Token,
      body: { phone: '+91 98400 12345', role: 'admin' },
    });
    assert.equal(rPrivField.statusCode, 403);

    const rPwdMix = await callApi(profileUpdateHandler, {
      token: emp41005Token,
      body: { phone: '+91 98400 12345', newPassword: 'ShouldNotBeHere#1' },
    });
    assert.equal(rPwdMix.statusCode, 403);

    const rBadAvatar = await callApi(profileUpdateHandler, {
      token: emp41005Token,
      body: { avatarUrl: 'javascript:alert(1)' },
    });
    assert.equal(rBadAvatar.statusCode, 400);

    // /api/admin/settings enforces admin-only access, validates bounds, computes graceCutoffMinutes, writes audit log
    const rEmpSettings = await callApi(adminSettingsHandler, {
      token: emp41005Token,
      body: {
        shiftStart: '09:30',
        shiftEnd: '18:00',
        gracePeriodMinutes: 15,
        geofenceRadiusMeters: 2000,
        autoCheckout: true,
      },
    });
    assert.equal(rEmpSettings.statusCode, 403);

    const rBadRadius = await callApi(adminSettingsHandler, {
      token: msirAdminIdToken,
      body: {
        shiftStart: '09:30',
        shiftEnd: '18:00',
        gracePeriodMinutes: 15,
        geofenceRadiusMeters: 999999,
        autoCheckout: true,
      },
    });
    assert.equal(rBadRadius.statusCode, 400);

    const rAdminSettings = await callApi(adminSettingsHandler, {
      token: msirAdminIdToken,
      body: {
        shiftStart: '09:30',
        shiftEnd: '18:00',
        gracePeriodMinutes: 15,
        geofenceRadiusMeters: 1500,
        autoCheckout: true,
        weeklyOffDays: [0, 6],
        holidays: [{ date: '2026-12-25', name: 'Christmas', type: 'National' }],
      },
    });
    assert.equal(rAdminSettings.statusCode, 200);
    assert.equal(rAdminSettings.body.settings.graceCutoffMinutes, 9 * 60 + 45);
    const settingsDoc = await adminDb.doc('companies/MSIR/settings/attendance').get();
    assert.equal(settingsDoc.data()?.geofenceRadiusMeters, 1500);
    assert.equal(settingsDoc.data()?.graceCutoffMinutes, 585);

    const logs = (await adminDb.collection('companies/MSIR/audit_logs').get()).docs.map((d) => d.data().action);
    assert.ok(logs.includes('PROFILE_UPDATED'));
    assert.ok(logs.includes('ATTENDANCE_SETTINGS_UPDATED'));
  });

  await testEnv.cleanup();
});
