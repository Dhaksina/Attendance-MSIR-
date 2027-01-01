import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { assertFails, initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, getDoc } from 'firebase/firestore';
import { initializeApp as initAdminApp, getApps } from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import { FieldValue, getFirestore as getAdminDb } from 'firebase-admin/firestore';
import jitiFactory from 'jiti';

const PROJECT_ID = 'attendancemsir';
const jiti = jitiFactory(import.meta.url, { interopDefault: true });
const unwrapDefault = (m) => (m && typeof m === 'object' && 'default' in m ? m.default : m);

const fbLib = jiti('../api/_lib/firebaseAdmin.ts');
const loginHandler = unwrapDefault(jiti('../api/auth/login.ts'));
const changePwdHandler = unwrapDefault(jiti('../api/auth/_changePassword.ts'));
const employeesHandler = unwrapDefault(jiti('../api/admin/employees.ts'));
const settingsHandler = unwrapDefault(jiti('../api/admin/settings.ts'));
const profileUpdateHandler = unwrapDefault(jiti('../api/auth/_profileUpdate.ts'));
const punchHandler = unwrapDefault(jiti('../api/attendance/punch.ts'));
const approvalsHandler = unwrapDefault(jiti('../api/approvals/action.ts'));
const compOffHandler = unwrapDefault(jiti('../api/attendance/comp-off.ts'));
const submitClaimHandler = unwrapDefault(jiti('../api/claims/submit.ts'));
const reviewClaimHandler = unwrapDefault(jiti('../api/claims/review.ts'));
const paymentsHandler = unwrapDefault(jiti('../api/claims/_payments.ts'));
const siteAllowanceHandler = unwrapDefault(jiti('../api/claims/_siteAllowance.ts'));
const advancesHandler = unwrapDefault(jiti('../api/claims/advances.ts'));
const claimsSettingsHandler = unwrapDefault(jiti('../api/claims/_settings.ts'));

const managerScope = jiti('../src/utils/managerScope.ts');
const monthlyReport = jiti('../src/utils/monthlyAttendanceReport.ts');
const empCal = jiti('../src/utils/employeeCalendarData.ts');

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

async function callApi(
  handler,
  { method = 'POST', body = {}, token = null, ip = '127.0.0.1', headers = {}, socketIp }
) {
  const req = {
    method,
    body,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      'x-forwarded-for': ip,
      ...headers,
    },
    socket: { remoteAddress: socketIp ?? ip },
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
  if (!r.ok) throw new Error(`Token exchange failed: ${JSON.stringify(data)}`);
  return data.idToken;
}

test('Phase 1B: Atomic Lifecycle/Rollback (C-03), Rate-Limit/Proxy/Audit (H-08) & Boundaries/Mutual-Exclusion/Scope/Self-Restrictions (H-09)', async (t) => {
  const fsHostPort = (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080').split(':');
  const testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      host: fsHostPort[0],
      port: Number(fsHostPort[1]),
      rules: fs.readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8'),
    },
  });
  await testEnv.clearFirestore();

  if (getApps().length === 0) {
    initAdminApp({ projectId: PROJECT_ID });
  }
  const db = getAdminDb();
  const auth = getAdminAuth();
  const existingUsers = await auth.listUsers(1000);
  await Promise.all(existingUsers.users.map((u) => auth.deleteUser(u.uid)));

  const cid = 'P1B_CO';
  const istToday = fbLib.getIstNowParts().dateStr;
  const addDaysIso = (iso, delta) => {
    const [y, m, d] = iso.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + delta));
    return dt.toISOString().slice(0, 10);
  };
  const nextWeekdayNotToday = (startIso, weeklyOffs = [0, 6]) => {
    let cur = startIso;
    for (let i = 0; i < 15; i++) {
      const [y, m, d] = cur.split('-').map(Number);
      const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
      if (!weeklyOffs.includes(dow)) return cur;
      cur = addDaysIso(cur, 1);
    }
    return startIso;
  };
  const pastWorkingDay = (() => {
    let cur = addDaysIso(istToday, -3);
    for (let i = 0; i < 10; i++) {
      const [y, m, d] = cur.split('-').map(Number);
      const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
      if (dow !== 0 && dow !== 6) return cur;
      cur = addDaysIso(cur, -1);
    }
    return addDaysIso(istToday, -1);
  })();
  const futureWorkingDay = nextWeekdayNotToday(addDaysIso(istToday, 1));
  const futureWorkingDay2 = nextWeekdayNotToday(addDaysIso(futureWorkingDay, 1));
  const futureWorkingDay3 = nextWeekdayNotToday(addDaysIso(futureWorkingDay2, 1));

  // Seed company + ADMIN + office coordinates match
  const adminEmail = `u.${crypto.randomUUID()}@auth.atenhr.invalid`;
  const adminUser = await auth.createUser({ email: adminEmail, password: 'AdminP1B#2026', displayName: 'P1B Admin' });
  await auth.setCustomUserClaims(adminUser.uid, {
    companyId: cid,
    employeeId: 'ADMIN',
    role: 'admin',
    authVersion: 1,
  });
  await db.doc(`companies/${cid}`).set({
    companyId: cid,
    companyName: 'Phase 1B Precision Ltd',
    packageType: 'HRMS + Claims',
    claimsEnabled: true,
    status: 'Active',
  });
  await db.doc(`companies/${cid}/settings/attendance`).set({
    companyId: cid,
    shiftStart: '09:00',
    shiftEnd: '17:30',
    gracePeriodMinutes: 180,
    graceCutoffMinutes: 23 * 60 + 59,
    geofenceRadiusMeters: 2000,
    autoCheckout: true,
    officeLatitude: 12.9516,
    officeLongitude: 80.141,
    weeklyOffDays: [0, 6],
    holidays: [],
  });
  await db.doc(`companies/${cid}/employees/ADMIN`).set({
    id: 'ADMIN',
    companyId: cid,
    employeeId: 'ADMIN',
    authUid: adminUser.uid,
    role: 'admin',
    fullName: 'P1B Admin',
    department: 'Administration',
    designation: 'Company Administrator',
    status: 'Active',
    joiningDate: '2026-01-01',
    authVersion: 1,
  });
  await db.doc(`sys_auth_directory/${cid}__ADMIN`).set({
    companyId: cid,
    loginId: 'ADMIN',
    employeeId: 'ADMIN',
    authUid: adminUser.uid,
    internalAuthEmail: adminEmail,
    role: 'admin',
    authVersion: 1,
    mustChangePassword: false,
    forcePasswordChange: false,
  });

  const adminLogin = await callApi(loginHandler, {
    body: { companyCode: cid, loginId: 'admin', password: 'AdminP1B#2026' },
    ip: '203.0.113.10',
  });
  assert.equal(adminLogin.statusCode, 200);
  const adminToken = await exchangeCustomTokenForIdToken(adminLogin.body.customToken);

  await t.test('C-03.1: Pre-Auth validation prevents orphaned Auth users on bad grossSalary, invalid dates, bad subordinateIds & concurrent creates', async () => {
    const usersBefore = (await auth.listUsers(1000)).users.length;

    const badSalary = await callApi(employeesHandler, {
      token: adminToken,
      body: {
        action: 'create',
        payload: { employeeId: 'EMP_BAD_SAL', fullName: 'Bad Sal', grossSalary: -500 },
      },
    });
    assert.equal(badSalary.statusCode, 400);

    const badDate = await callApi(employeesHandler, {
      token: adminToken,
      body: {
        action: 'create',
        payload: { employeeId: 'EMP_BAD_DT', fullName: 'Bad Date', joiningDate: '2026-02-30' },
      },
    });
    assert.equal(badDate.statusCode, 400);

    const badSub = await callApi(employeesHandler, {
      token: adminToken,
      body: {
        action: 'create',
        payload: {
          employeeId: 'MGR_BAD_SUB',
          fullName: 'Mgr Bad Sub',
          role: 'manager',
          subordinateIds: ['DOES_NOT_EXIST'],
        },
      },
    });
    assert.equal(badSub.statusCode, 400);

    assert.equal((await auth.listUsers(1000)).users.length, usersBefore, 'No orphaned Auth user allowed when validation fails');

    // Concurrent create race for the SAME employeeId -> 1 succeeds (201), 1 fails (409), net +1 Auth user
    const [r1, r2] = await Promise.all([
      callApi(employeesHandler, {
        token: adminToken,
        body: {
          action: 'create',
          payload: {
            employeeId: 'MGR_P1B',
            fullName: 'Manager P1B',
            role: 'manager',
            joiningDate: '2026-01-01',
            initialPassword: 'MgrP1B#2026!',
          },
        },
      }),
      callApi(employeesHandler, {
        token: adminToken,
        body: {
          action: 'create',
          payload: {
            employeeId: 'MGR_P1B',
            fullName: 'Manager P1B Race',
            role: 'manager',
            joiningDate: '2026-01-01',
            initialPassword: 'MgrP1B#2026!',
          },
        },
      }),
    ]);
    const codes = [r1.statusCode, r2.statusCode].sort();
    assert.deepEqual(codes, [201, 409]);
    assert.equal((await auth.listUsers(1000)).users.length, usersBefore + 1, 'Losing concurrent create rolled back its Auth user');
  });

  // Provision EMP_P1B assigned to MGR_P1B
  const createEmp = await callApi(employeesHandler, {
    token: adminToken,
    body: {
      action: 'create',
      payload: {
        employeeId: 'EMP_P1B',
        fullName: 'Employee P1B',
        email: 'emp.p1b@msir.test',
        phone: '+91 98400 11111',
        role: 'employee',
        managerEmployeeId: 'mgr_p1b', // intentionally lowercase to verify normalization on write
        joiningDate: '2026-01-01',
        grossSalary: 30000,
        geofenceEnabled: true,
        initialPassword: 'EmpP1B#2026!',
      },
    },
  });
  assert.equal(createEmp.statusCode, 201);
  assert.equal(createEmp.body.employee.managerEmployeeId, 'MGR_P1B');

  await t.test('C-03.2: Auth mutation failures trigger safe rollback/compensation for create, update, set_status, reset_password & change-password', async (st) => {
    const usersBefore = (await auth.listUsers(1000)).users.length;

    // 1. Mock Auth setCustomUserClaims failure during create -> deletes created Auth user & writes no Firestore docs
    const mockClaimsCreate = st.mock.method(auth, 'setCustomUserClaims', async () => {
      throw new Error('Simulated claims failure on create');
    });
    const rFailCreate = await callApi(employeesHandler, {
      token: adminToken,
      body: {
        action: 'create',
        payload: { employeeId: 'EMP_RB_CREATE', fullName: 'Rollback Create' },
      },
    });
    mockClaimsCreate.mock.restore();
    assert.equal(rFailCreate.statusCode, 500);
    assert.equal((await auth.listUsers(1000)).users.length, usersBefore);
    assert.equal((await db.doc(`companies/${cid}/employees/EMP_RB_CREATE`).get()).exists, false);

    // 2. Mock Auth updateUser failure during set_status -> Firestore status/relievingDate/authVersion rolled back cleanly
    const empBeforeStatus = (await db.doc(`companies/${cid}/employees/EMP_P1B`).get()).data();
    const mockUpdateFail = st.mock.method(auth, 'updateUser', async () => {
      throw new Error('Simulated Auth outage during status change');
    });
    const rStatusRb = await callApi(employeesHandler, {
      token: adminToken,
      body: {
        action: 'set_status',
        payload: { employeeId: 'EMP_P1B', status: 'Inactive', relievingDate: '2026-12-20' },
      },
    });
    mockUpdateFail.mock.restore();
    assert.equal(rStatusRb.statusCode, 500);
    const empAfterStatusRb = (await db.doc(`companies/${cid}/employees/EMP_P1B`).get()).data();
    assert.equal(empAfterStatusRb.status, empBeforeStatus.status);
    assert.equal(empAfterStatusRb.relievingDate ?? null, empBeforeStatus.relievingDate ?? null);
    assert.equal(empAfterStatusRb.authVersion, empBeforeStatus.authVersion);

    // 3. Mock Auth setCustomUserClaims failure during update role/team/manager change -> full rollback (emp, subordinates, pending leaves/regs/claims & Auth)
    const rbMgrId = 'MGR_RB_FULL';
    const subStayId = 'EMP_SUB_STAY';
    const subJoinId = 'EMP_SUB_JOIN';
    assert.equal(
      (
        await callApi(employeesHandler, {
          token: adminToken,
          body: {
            action: 'create',
            payload: {
              employeeId: rbMgrId,
              fullName: 'Rollback Manager',
              role: 'manager',
              joiningDate: '2026-01-01',
              initialPassword: 'MgrRbPass#2026!',
            },
          },
        })
      ).statusCode,
      201
    );
    assert.equal(
      (
        await callApi(employeesHandler, {
          token: adminToken,
          body: {
            action: 'create',
            payload: {
              employeeId: subStayId,
              fullName: 'Sub Stay',
              role: 'employee',
              managerEmployeeId: rbMgrId,
              joiningDate: '2026-01-01',
            },
          },
        })
      ).statusCode,
      201
    );
    assert.equal(
      (
        await callApi(employeesHandler, {
          token: adminToken,
          body: {
            action: 'create',
            payload: {
              employeeId: subJoinId,
              fullName: 'Sub Join',
              role: 'employee',
              managerEmployeeId: null,
              joiningDate: '2026-01-01',
            },
          },
        })
      ).statusCode,
      201
    );

    const pendingLeaveRbRef = db.doc(`companies/${cid}/leave_requests/LR_RB_TEST`);
    const pendingRegRbRef = db.doc(`companies/${cid}/regularization_requests/REG_RB_TEST`);
    const openClaimRbRef = db.doc(`companies/${cid}/claims/${cid}_${rbMgrId}_2026-12`);
    await Promise.all([
      pendingLeaveRbRef.set({
        id: 'LR_RB_TEST',
        companyId: cid,
        employeeId: rbMgrId,
        managerEmployeeId: null,
        status: 'Pending',
        fromDate: futureWorkingDay,
        toDate: futureWorkingDay,
      }),
      pendingRegRbRef.set({
        id: 'REG_RB_TEST',
        companyId: cid,
        employeeId: rbMgrId,
        managerEmployeeId: null,
        status: 'Pending',
        date: pastWorkingDay,
      }),
      openClaimRbRef.set({
        id: `${cid}_${rbMgrId}_2026-12`,
        companyId: cid,
        employeeId: rbMgrId,
        managerEmployeeId: null,
        managerName: 'Executive Management',
        status: 'Draft',
      }),
    ]);

    const mgrRbBefore = (await db.doc(`companies/${cid}/employees/${rbMgrId}`).get()).data();
    const mockClaimsUpdate = st.mock.method(auth, 'setCustomUserClaims', async () => {
      throw new Error('Simulated Auth claims outage during update');
    });
    const rUpdateRb = await callApi(employeesHandler, {
      token: adminToken,
      body: {
        action: 'update',
        payload: {
          employeeId: rbMgrId,
          status: 'Inactive',
          relievingDate: '2026-12-25',
          managerEmployeeId: 'MGR_P1B',
          subordinateIds: [subJoinId],
          reassignSubordinatesTo: 'MGR_P1B',
        },
      },
    });
    mockClaimsUpdate.mock.restore();
    assert.equal(rUpdateRb.statusCode, 500);

    const mgrRbAfter = (await db.doc(`companies/${cid}/employees/${rbMgrId}`).get()).data();
    assert.equal(mgrRbAfter.role, 'manager');
    assert.equal(mgrRbAfter.status, 'Active');
    assert.equal(mgrRbAfter.managerEmployeeId, null);
    assert.equal(mgrRbAfter.authVersion, mgrRbBefore.authVersion);
    assert.equal((await auth.getUser(mgrRbAfter.authUid)).disabled, false);

    // Subordinate assignments & pending request managerEmployeeId MUST also roll back cleanly (HIGH-01)
    assert.equal((await db.doc(`companies/${cid}/employees/${subStayId}`).get()).data()?.managerEmployeeId, rbMgrId);
    assert.equal((await db.doc(`companies/${cid}/employees/${subJoinId}`).get()).data()?.managerEmployeeId, null);
    assert.equal((await pendingLeaveRbRef.get()).data()?.managerEmployeeId, null);
    assert.equal((await pendingRegRbRef.get()).data()?.managerEmployeeId, null);
    assert.equal((await openClaimRbRef.get()).data()?.managerEmployeeId, null);
    assert.equal((await openClaimRbRef.get()).data()?.managerName, 'Executive Management');

    // Clean up temporary pending docs on rbMgrId so future runs aren't cluttered
    await Promise.all([pendingLeaveRbRef.delete(), pendingRegRbRef.delete(), openClaimRbRef.delete()]);

    // 4. Mock Auth updateUser failure during reset_password -> reverts authVersion & leaves existing password intact
    const mockResetFail = st.mock.method(auth, 'updateUser', async () => {
      throw new Error('Simulated Auth outage on password reset');
    });
    const rResetRb = await callApi(employeesHandler, {
      token: adminToken,
      body: { action: 'reset_password', payload: { employeeId: 'EMP_P1B' } },
    });
    mockResetFail.mock.restore();
    assert.equal(rResetRb.statusCode, 500);
    const empAfterResetRb = (await db.doc(`companies/${cid}/employees/EMP_P1B`).get()).data();
    assert.equal(empAfterResetRb.authVersion, empBeforeStatus.authVersion);

    // 5. Log in with EMP_P1B and verify change-password revoke-failure ordering + claims-failure rollback (MEDIUM-02)
    const loginEmp = await callApi(loginHandler, {
      body: { companyCode: cid, loginId: 'EMP_P1B', password: 'EmpP1B#2026!' },
      ip: '198.51.100.20',
    });
    assert.equal(loginEmp.statusCode, 200);
    const empToken = await exchangeCustomTokenForIdToken(loginEmp.body.customToken);

    // 5a. If revokeRefreshTokens fails in change-password, updateUser MUST NOT be called (MEDIUM-02)
    let chgUpdateCalledOnRevFail = false;
    const origAuthUpdateForChg = auth.updateUser.bind(auth);
    const mockChgRevFail = st.mock.method(auth, 'revokeRefreshTokens', async () => {
      throw new Error('Simulated revoke failure during change-password');
    });
    const mockTrackChgUpdate = st.mock.method(auth, 'updateUser', async (...args) => {
      chgUpdateCalledOnRevFail = true;
      return origAuthUpdateForChg(...args);
    });
    const rChgRevFail = await callApi(changePwdHandler, {
      token: empToken,
      body: { currentPassword: 'EmpP1B#2026!', newPassword: 'EmpP1B#NeverApplied99' },
      ip: '198.51.100.20',
    });
    mockChgRevFail.mock.restore();
    mockTrackChgUpdate.mock.restore();
    assert.equal(rChgRevFail.statusCode, 500);
    assert.equal(chgUpdateCalledOnRevFail, false, 'change-password must revoke tokens BEFORE calling updateUser');
    assert.equal((await db.doc(`companies/${cid}/employees/EMP_P1B`).get()).data()?.authVersion, empBeforeStatus.authVersion);

    // 5b. Simulated claims failure in change-password rolls back password + authVersion
    const mockClaimsChg = st.mock.method(auth, 'setCustomUserClaims', async () => {
      throw new Error('Simulated claims failure on change-password');
    });
    const rChgRb = await callApi(changePwdHandler, {
      token: empToken,
      body: { currentPassword: 'EmpP1B#2026!', newPassword: 'EmpP1B#Rotated99' },
      ip: '198.51.100.20',
    });
    mockClaimsChg.mock.restore();
    assert.equal(rChgRb.statusCode, 500);

    // 5c. Strict authVersion check rejects token missing authVersion claim when employee record has numeric authVersion (MEDIUM-02)
    await auth.setCustomUserClaims(empBeforeStatus.authUid, {
      companyId: cid,
      employeeId: 'EMP_P1B',
      role: 'employee',
    });
    const missingVerCustomToken = await auth.createCustomToken(empBeforeStatus.authUid, {
      companyId: cid,
      employeeId: 'EMP_P1B',
      role: 'employee',
    });
    const missingVerIdToken = await exchangeCustomTokenForIdToken(missingVerCustomToken);
    const rMissingVer = await callApi(profileUpdateHandler, {
      token: missingVerIdToken,
      body: { phone: '+91 90000 11111' },
    });
    await auth.setCustomUserClaims(empBeforeStatus.authUid, {
      companyId: cid,
      employeeId: 'EMP_P1B',
      role: 'employee',
      authVersion: empBeforeStatus.authVersion,
    });
    assert.equal(rMissingVer.statusCode, 401, 'requireVerifiedCaller must reject tokens lacking authVersion when employee doc enforces numeric authVersion');

    // Verify Auth password rolled back to old password AND Firestore authVersion preserved!
    const loginOldPwdAfterRb = await callApi(loginHandler, {
      body: { companyCode: cid, loginId: 'EMP_P1B', password: 'EmpP1B#2026!' },
      ip: '198.51.100.21',
    });
    assert.equal(loginOldPwdAfterRb.statusCode, 200);
    const rbActions = (await db.collection(`companies/${cid}/audit_logs`).get()).docs.map((d) => d.data().action);
    assert.ok(rbActions.includes('EMPLOYEE_STATUS_ROLLED_BACK'));
    assert.ok(rbActions.includes('EMPLOYEE_UPDATE_ROLLED_BACK'));
    assert.ok(rbActions.includes('PASSWORD_RESET_ROLLED_BACK'));
    assert.ok(rbActions.includes('PASSWORD_CHANGE_ROLLED_BACK'));
  });

  await t.test('C-03.3: Password reset ordering (revoke before update), bounded claims retry, deferred claims non-lockout, login reconciliation & concurrent reset', async (st) => {
    const resetTargetId = 'EMP_RST_OPT';
    const initialSecret = 'InitRstPass#2026!';
    const rCreateTgt = await callApi(employeesHandler, {
      token: adminToken,
      body: {
        action: 'create',
        payload: {
          employeeId: resetTargetId,
          fullName: 'Reset Flow Tester',
          role: 'employee',
          joiningDate: '2026-01-01',
          initialPassword: initialSecret,
        },
      },
    });
    assert.equal(rCreateTgt.statusCode, 201);
    const targetUid = rCreateTgt.body.employee.authUid;

    // 1. Revoke-failure-before-password-change rollback: updateUser must NOT be called & existing password stays valid
    const beforeRevEmp = (await db.doc(`companies/${cid}/employees/${resetTargetId}`).get()).data();
    let updateCalledWhenRevokeFailed = false;
    const origUpdateUser = auth.updateUser.bind(auth);
    const mockRevokeFail = st.mock.method(auth, 'revokeRefreshTokens', async () => {
      throw new Error('Simulated revokeRefreshTokens outage');
    });
    const mockTrackUpdate = st.mock.method(auth, 'updateUser', async (...args) => {
      updateCalledWhenRevokeFailed = true;
      return origUpdateUser(...args);
    });
    const rRevFail = await callApi(employeesHandler, {
      token: adminToken,
      body: { action: 'reset_password', payload: { employeeId: resetTargetId } },
    });
    mockRevokeFail.mock.restore();
    mockTrackUpdate.mock.restore();

    assert.equal(rRevFail.statusCode, 500);
    assert.equal(rRevFail.body.tempPassword, undefined);
    assert.equal(updateCalledWhenRevokeFailed, false, 'Password update must NOT run if session revocation fails');
    const afterRevEmp = (await db.doc(`companies/${cid}/employees/${resetTargetId}`).get()).data();
    assert.equal(afterRevEmp.authVersion, beforeRevEmp.authVersion);
    assert.equal(afterRevEmp.mustChangePassword, beforeRevEmp.mustChangePassword);

    // Employee still logs in cleanly with initialSecret
    const loginStillWorks = await callApi(loginHandler, {
      body: { companyCode: cid, loginId: resetTargetId, password: initialSecret },
      ip: '198.51.100.31',
    });
    assert.equal(loginStillWorks.statusCode, 200);
    const activeOldToken = await exchangeCustomTokenForIdToken(loginStillWorks.body.customToken);

    // 2. Transient setCustomUserClaims failure -> bounded retry succeeds cleanly on 3rd attempt
    const origSetClaims = auth.setCustomUserClaims.bind(auth);
    let transientCalls = 0;
    const mockTransientClaims = st.mock.method(auth, 'setCustomUserClaims', async (uid, claims) => {
      transientCalls += 1;
      if (transientCalls < 3) {
        throw new Error(`Transient claims error #${transientCalls}`);
      }
      return origSetClaims(uid, claims);
    });
    const rTransient = await callApi(employeesHandler, {
      token: adminToken,
      body: { action: 'reset_password', payload: { employeeId: resetTargetId } },
    });
    mockTransientClaims.mock.restore();

    assert.equal(rTransient.statusCode, 200);
    assert.equal(rTransient.body.claimsSyncPending, false);
    assert.equal(transientCalls, 3, 'Expected bounded retry to recover on 3rd attempt');
    const tempPwdAfterRetry = rTransient.body.tempPassword;
    assert.ok(typeof tempPwdAfterRetry === 'string' && tempPwdAfterRetry.length >= 12);
    const userAfterTransient = await auth.getUser(targetUid);
    assert.equal(userAfterTransient.customClaims?.authVersion, beforeRevEmp.authVersion + 1);

    // Sign in with tempPwdAfterRetry -> capture active token BEFORE next deferred test
    const loginMid = await callApi(loginHandler, {
      body: { companyCode: cid, loginId: resetTargetId, password: tempPwdAfterRetry },
      ip: '198.51.100.32',
    });
    assert.equal(loginMid.statusCode, 200);
    const midVersionToken = await exchangeCustomTokenForIdToken(loginMid.body.customToken);

    // 3. Persistent setCustomUserClaims failure after revoke + updateUser succeeded -> zero-lockout + login reconciliation
    const empBeforeDeferred = (await db.doc(`companies/${cid}/employees/${resetTargetId}`).get()).data();
    const expectedBumpedVersion = Number(empBeforeDeferred.authVersion) + 1;
    let claimsAttempts = 0;
    const mockPersistentClaimsFail = st.mock.method(auth, 'setCustomUserClaims', async () => {
      claimsAttempts += 1;
      throw new Error('Persistent claims endpoint unavailable');
    });
    const rDeferred = await callApi(employeesHandler, {
      token: adminToken,
      body: { action: 'reset_password', payload: { employeeId: resetTargetId } },
    });
    mockPersistentClaimsFail.mock.restore();

    assert.equal(claimsAttempts, 3);
    assert.equal(rDeferred.statusCode, 200, 'Must return tempPassword safely instead of discarding it on deferred claim sync');
    assert.equal(rDeferred.body.claimsSyncPending, true);
    assert.ok(typeof rDeferred.body.warning === 'string' && rDeferred.body.warning.length > 10);
    const deferredTempPwd = rDeferred.body.tempPassword;
    assert.ok(typeof deferredTempPwd === 'string' && deferredTempPwd.length >= 12);

    // Plaintext deferredTempPwd MUST NOT appear in Firestore docs or audit logs
    const empAfterDeferred = (await db.doc(`companies/${cid}/employees/${resetTargetId}`).get()).data();
    const mapAfterDeferred = (await db.doc(`sys_auth_directory/${cid}__${resetTargetId}`).get()).data();
    assert.equal(empAfterDeferred.authVersion, expectedBumpedVersion);
    assert.equal(JSON.stringify(empAfterDeferred).includes(deferredTempPwd), false);
    assert.equal(JSON.stringify(mapAfterDeferred).includes(deferredTempPwd), false);

    const deferredAuditSnap = await db
      .collection(`companies/${cid}/audit_logs`)
      .where('action', '==', 'PASSWORD_RESET_CLAIMS_SYNC_DEFERRED')
      .where('targetId', '==', resetTargetId)
      .get();
    assert.equal(deferredAuditSnap.empty, false);
    assert.equal(JSON.stringify(deferredAuditSnap.docs[0].data()).includes(deferredTempPwd), false);

    // Prior active tokens (both pre-reset and mid-reset) are blocked by API authVersion/revocation & Firestore rules!
    const oldApiCheck = await callApi(profileUpdateHandler, {
      token: midVersionToken,
      body: { phone: '+91 90000 00000' },
    });
    assert.equal(oldApiCheck.statusCode, 401);
    const initialOldApiCheck = await callApi(profileUpdateHandler, {
      token: activeOldToken,
      body: { phone: '+91 90000 00000' },
    });
    assert.equal(initialOldApiCheck.statusCode, 401);

    const staleClientDb = testEnv
      .authenticatedContext(targetUid, {
        companyId: cid,
        employeeId: resetTargetId,
        role: 'employee',
        authVersion: empBeforeDeferred.authVersion,
      })
      .firestore();
    await assertFails(getDoc(doc(staleClientDb, `companies/${cid}/employees/${resetTargetId}`)));

    // Previous password fails login
    const prevPwdLoginFail = await callApi(loginHandler, {
      body: { companyCode: cid, loginId: resetTargetId, password: tempPwdAfterRetry },
      ip: '198.51.100.33',
    });
    assert.equal(prevPwdLoginFail.statusCode, 401);

    // Employee signs in with deferredTempPwd -> login reconciles Auth customClaims.authVersion synchronously & forces rotation
    const deferredLogin = await callApi(loginHandler, {
      body: { companyCode: cid, loginId: resetTargetId, password: deferredTempPwd },
      ip: '198.51.100.34',
    });
    assert.equal(deferredLogin.statusCode, 200);
    assert.equal(deferredLogin.body.mustChangePassword, true);
    assert.equal(deferredLogin.body.forcePasswordChange, true);
    const reconciledUser = await auth.getUser(targetUid);
    assert.equal(reconciledUser.customClaims?.authVersion, expectedBumpedVersion, 'login.ts must reconcile stale authVersion claim');

    const freshTempToken = await exchangeCustomTokenForIdToken(deferredLogin.body.customToken);
    const rotatedFinalPwd = 'Rotated#FinalOpt99';
    const rCompleteRotation = await callApi(changePwdHandler, {
      token: freshTempToken,
      body: { currentPassword: deferredTempPwd, newPassword: rotatedFinalPwd },
      ip: '198.51.100.34',
    });
    assert.equal(rCompleteRotation.statusCode, 200);
    const rotatedToken = await exchangeCustomTokenForIdToken(rCompleteRotation.body.customToken);
    const rAfterRotation = await callApi(profileUpdateHandler, {
      token: rotatedToken,
      body: { phone: '+91 98400 77777' },
    });
    assert.equal(rAfterRotation.statusCode, 200);

    // 4. Concurrent reset_password serialization (MEDIUM-01): slow 1st reset must NOT overwrite 2nd reset's password/claims
    const preConcEmp = (await db.doc(`companies/${cid}/employees/${resetTargetId}`).get()).data();
    const preConcVer = Number(preConcEmp.authVersion);
    const writtenPasswordsInOrder = [];
    const origConcUpdate = auth.updateUser.bind(auth);
    let concUpdateCallCount = 0;
    const mockSlowFirstReset = st.mock.method(auth, 'updateUser', async (uidArg, opts) => {
      concUpdateCallCount += 1;
      if (concUpdateCallCount === 1) {
        await new Promise((r) => setTimeout(r, 120));
      }
      if (opts?.password) writtenPasswordsInOrder.push(opts.password);
      return origConcUpdate(uidArg, opts);
    });
    const [conc1, conc2] = await Promise.all([
      callApi(employeesHandler, {
        token: adminToken,
        body: { action: 'reset_password', payload: { employeeId: resetTargetId } },
      }),
      callApi(employeesHandler, {
        token: adminToken,
        body: { action: 'reset_password', payload: { employeeId: resetTargetId } },
      }),
    ]);
    mockSlowFirstReset.mock.restore();
    assert.equal(conc1.statusCode, 200);
    assert.equal(conc2.statusCode, 200);
    assert.notEqual(conc1.body.tempPassword, conc2.body.tempPassword);
    assert.equal(writtenPasswordsInOrder.length, 2);
    const postConcEmp = (await db.doc(`companies/${cid}/employees/${resetTargetId}`).get()).data();
    assert.equal(postConcEmp.authVersion, preConcVer + 2, 'Concurrent resets must serialize authVersion cleanly');
    const postConcUser = await auth.getUser(targetUid);
    assert.equal(
      postConcUser.customClaims?.authVersion,
      preConcVer + 2,
      'Custom claims authVersion must stay at latest serialized version without out-of-order downgrade'
    );
    const winningPwd = writtenPasswordsInOrder[1];
    const supersededPwd = writtenPasswordsInOrder[0];
    const winLogin = await callApi(loginHandler, {
      body: { companyCode: cid, loginId: resetTargetId, password: winningPwd },
      ip: '198.51.100.35',
    });
    assert.equal(winLogin.statusCode, 200, 'Final serialized reset password MUST work');
    const staleLogin = await callApi(loginHandler, {
      body: { companyCode: cid, loginId: resetTargetId, password: supersededPwd },
      ip: '198.51.100.36',
    });
    assert.equal(staleLogin.statusCode, 401, 'Superseded concurrent password must not resurrect out-of-order');

    // 4b. Active auth lock exhaustion returns 409 Conflict cleanly without mutating Auth or Firestore (MEDIUM-01)
    const activeLockRef = db.doc(`sys_rate_limits/authlock_${fbLib.sha256(`${cid}__${resetTargetId}`)}`);
    await activeLockRef.set({
      opId: 'simulated-stalled-holder',
      action: 'admin_reset_password',
      expiresAtMs: Date.now() + 20000,
    });
    const rLockConflict = await callApi(employeesHandler, {
      token: adminToken,
      body: { action: 'reset_password', payload: { employeeId: resetTargetId } },
    });
    await activeLockRef.delete();
    assert.equal(rLockConflict.statusCode, 409);
    assert.equal((await db.doc(`companies/${cid}/employees/${resetTargetId}`).get()).data()?.authVersion, preConcVer + 2);

    // 4c. Concurrent set_status vs change-password serialization leaves Auth & Firestore synchronized
    const concEmpToken = await exchangeCustomTokenForIdToken(winLogin.body.customToken);
    const [rConcStatus, rConcChgPwd] = await Promise.all([
      callApi(employeesHandler, {
        token: adminToken,
        body: { action: 'set_status', payload: { employeeId: resetTargetId, status: 'On Probation' } },
      }),
      callApi(changePwdHandler, {
        token: concEmpToken,
        body: { currentPassword: winningPwd, newPassword: 'Rotated#ConcSafe99' },
        ip: '198.51.100.37',
      }),
    ]);
    assert.ok([200, 401].includes(rConcChgPwd.statusCode));
    assert.ok(
      [200, 409].includes(rConcStatus.statusCode),
      'Concurrent set_status must succeed (200) or fail closed on employee auth lock (409)'
    );
    assert.ok(
      rConcChgPwd.statusCode === 200 || rConcStatus.statusCode === 200,
      'At least one serialized concurrent operation must succeed'
    );
    const syncedEmp = (await db.doc(`companies/${cid}/employees/${resetTargetId}`).get()).data();
    const syncedUser = await auth.getUser(targetUid);
    if (rConcStatus.statusCode === 200) {
      assert.equal(syncedEmp.status, 'On Probation');
    } else {
      assert.notEqual(syncedEmp.status, 'On Probation', '409 lock conflict must not leave partial status mutation');
    }
    assert.equal(syncedUser.customClaims?.authVersion, syncedEmp.authVersion);
  });

  await t.test('H-08: Trusted proxy IP extraction, atomic concurrent login rate limiting & complete before/after audit records', async () => {
    // 1. Trusted proxy IP spoofing tests
    const spoofedBehindProxy = fbLib.getClientIp({
      headers: { 'x-forwarded-for': '198.51.100.1, 203.0.113.77' },
      socket: { remoteAddress: '127.0.0.1' },
    });
    assert.equal(spoofedBehindProxy, '203.0.113.77', 'Must ignore leftmost spoofed IP and take rightmost client IP');

    const directPublicSocket = fbLib.getClientIp({
      headers: { 'x-forwarded-for': '8.8.8.8' },
      socket: { remoteAddress: '203.0.113.88' },
    });
    assert.equal(directPublicSocket, '203.0.113.88', 'Direct non-proxy public connection must ignore X-Forwarded-For');

    const prevVercelFlag = process.env.VERCEL;
    process.env.VERCEL = '1';
    const vercelEdgeIp = fbLib.getClientIp({
      headers: {
        'x-forwarded-for': '198.51.100.1, 10.0.0.5',
        'x-vercel-forwarded-for': '203.0.113.99',
      },
      socket: { remoteAddress: '10.0.0.1' },
    });
    if (prevVercelFlag === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = prevVercelFlag;
    assert.equal(vercelEdgeIp, '203.0.113.99', 'Vercel Edge must prefer x-vercel-forwarded-for');

    // 2. Concurrent bad-login storm (6 parallel failures) -> atomic counter increments to 6 cleanly & triggers 429 lockout
    const targetRaceUser = 'EMP_RACE_RL';
    const rRaceUser = await callApi(employeesHandler, {
      token: adminToken,
      body: {
        action: 'create',
        payload: {
          employeeId: targetRaceUser,
          fullName: 'Race Rate Limit User',
          initialPassword: 'RacePass#2026!',
        },
      },
    });
    assert.equal(rRaceUser.statusCode, 201);

    await Promise.all(
      Array.from({ length: 6 }, (_, idx) =>
        callApi(loginHandler, {
          body: { companyCode: cid, loginId: targetRaceUser, password: 'WrongPassword!' },
          // Even if attacker tries spoofing different leftmost IPs, rightmost peer IP matches:
          headers: { 'x-forwarded-for': `198.51.100.${idx + 1}, 203.0.113.200` },
          socketIp: '10.0.0.1',
        })
      )
    );

    const acctKey = `acct_${fbLib.sha256(`${cid}__${targetRaceUser}`)}`;
    const ipKey = `ip_${fbLib.sha256('203.0.113.200')}`;
    const [acctRL, ipRL] = await Promise.all([
      db.doc(`sys_rate_limits/${acctKey}`).get(),
      db.doc(`sys_rate_limits/${ipKey}`).get(),
    ]);
    assert.equal(acctRL.data()?.failures, 6, 'Concurrent failures must serialize atomically to exact count 6');
    assert.ok((acctRL.data()?.lockedUntilMs || 0) > Date.now());
    assert.equal(ipRL.data()?.failures, 6, 'IP counter must attribute all 6 requests to real client IP 203.0.113.200');

    const lockedLogin = await callApi(loginHandler, {
      body: { companyCode: cid, loginId: targetRaceUser, password: 'RacePass#2026!' },
      ip: '203.0.113.201',
    });
    assert.equal(lockedLogin.statusCode, 429);

    // 3. Complete before/after audit records + zero plaintext secret leakage
    const empLogSnap = await db
      .collection(`companies/${cid}/audit_logs`)
      .where('action', '==', 'EMPLOYEE_CREATED')
      .where('targetId', '==', targetRaceUser)
      .get();
    assert.equal(empLogSnap.empty, false);
    const createdAudit = empLogSnap.docs[0].data();
    assert.equal(createdAudit.before, null);
    assert.equal(createdAudit.after.employeeId, targetRaceUser);
    assert.equal(JSON.stringify(createdAudit).includes('RacePass#2026!'), false);

    const lockLogs = (
      await db
        .collection(`companies/${cid}/audit_logs`)
        .where('action', '==', 'LOGIN_LOCKOUT_TRIGGERED')
        .where('targetId', '==', targetRaceUser)
        .get()
    ).docs.map((d) => d.data());
    assert.ok(lockLogs.length >= 1);
    assert.ok(lockLogs[0].after.failures >= 5);
    assert.equal(lockLogs[0].after.status, 'locked');
  });

  await t.test('H-09: Date boundaries, leave-vs-attendance mutual exclusion, normalized manager scope & Admin self-transaction restrictions', async () => {
    const mgrLogin = await callApi(loginHandler, {
      body: { companyCode: cid, loginId: 'MGR_P1B', password: 'MgrP1B#2026!' },
      ip: '203.0.113.30',
    });
    assert.equal(mgrLogin.statusCode, 200);
    const mgrToken = await exchangeCustomTokenForIdToken(mgrLogin.body.customToken);

    const empLogin = await callApi(loginHandler, {
      body: { companyCode: cid, loginId: 'EMP_P1B', password: 'EmpP1B#2026!' },
      ip: '203.0.113.31',
    });
    assert.equal(empLogin.statusCode, 200);
    const empToken = await exchangeCustomTokenForIdToken(empLogin.body.customToken);

    // Enable site allowance for EMP_P1B (and block Admin configuring site allowance for themselves!)
    const selfCfgFail = await callApi(claimsSettingsHandler, {
      token: adminToken,
      body: {
        employeeSiteAllowance: { ADMIN: { enabled: true, dailyRate: 50 } },
      },
    });
    assert.equal(selfCfgFail.statusCode, 403);

    const validCfg = await callApi(claimsSettingsHandler, {
      token: adminToken,
      body: {
        employeeSiteAllowance: { EMP_P1B: { enabled: true, dailyRate: 50 } },
      },
    });
    assert.equal(validCfg.statusCode, 200);

    // 1. Admin self-transaction restrictions across all endpoints
    const adminSubmitClaim = await callApi(submitClaimHandler, {
      token: adminToken,
      body: { action: 'draft', claimMonthKey: istToday.slice(0, 7), visits: [] },
    });
    assert.equal(adminSubmitClaim.statusCode, 403);

    const adminSubmitLeave = await callApi(approvalsHandler, {
      token: adminToken,
      body: {
        action: 'submit_leave',
        category: 'Leave',
        leaveType: 'Casual Leave',
        fromDate: futureWorkingDay,
        toDate: futureWorkingDay,
        reason: 'Self admin leave attempt',
      },
    });
    assert.equal(adminSubmitLeave.statusCode, 403);

    const adminSelfAdv = await callApi(advancesHandler, {
      token: adminToken,
      body: {
        action: 'issue',
        employeeId: 'ADMIN',
        customerName: 'Self Client',
        siteLocation: 'Chennai',
        issuedAmount: 1000,
      },
    });
    assert.equal(adminSelfAdv.statusCode, 403);

    const adminSelfPayout = await callApi(compOffHandler, {
      token: adminToken,
      body: { action: 'generate_payout', employeeId: 'ADMIN', monthKey: istToday.slice(0, 7) },
    });
    assert.equal(adminSelfPayout.statusCode, 403);

    const adminSelfSa = await callApi(siteAllowanceHandler, {
      token: adminToken,
      body: { action: 'generate', employeeId: 'ADMIN', claimMonthKey: istToday.slice(0, 7) },
    });
    assert.equal(adminSelfSa.statusCode, 403);

    // Seed a direct ADMIN claim doc in Firestore to prove _payments & _siteAllowance adjust also block self-payment
    const adminClaimId = `${cid}_ADMIN_${istToday.slice(0, 7)}`;
    await db.doc(`companies/${cid}/claims/${adminClaimId}`).set({
      id: adminClaimId,
      companyId: cid,
      employeeId: 'ADMIN',
      status: 'Awaiting Payment',
      totalApproved: 500,
      totalPaid: 0,
      outstandingPayable: 500,
      siteAllowance: { status: 'Generated', generatedAmount: 50, approvedAmount: 50 },
    });
    const adminSelfPay = await callApi(paymentsHandler, {
      token: adminToken,
      body: { claimId: adminClaimId, amountPaid: 100, paymentMode: 'Cash' },
    });
    assert.equal(adminSelfPay.statusCode, 403);
    const adminSelfSaAdj = await callApi(siteAllowanceHandler, {
      token: adminToken,
      body: { action: 'adjust', claimId: adminClaimId, approvedAmount: 100, reason: 'Self increase' },
    });
    assert.equal(adminSelfSaAdj.statusCode, 403);

    // 2. Normalized Manager Scope (simulate legacy lowercase managerEmployeeId in DB -> normalized compare succeeds!)
    await db.doc(`companies/${cid}/employees/EMP_P1B`).update({ managerEmployeeId: '  mgr_p1b  ' });
    assert.equal(
      managerScope.isEmployeeAssignedToManager({ managerEmployeeId: '  mgr_p1b  ', manager: 'Unrelated' }, 'MGR_P1B'),
      true
    );
    assert.equal(
      managerScope.isEmployeeAssignedToManager({ managerEmployeeId: null, manager: 'MGR_P1B' }, 'MGR_P1B'),
      false,
      'Must never fall back to display name when managerEmployeeId is absent'
    );

    // 3. Joining / Relieving date boundary enforcement
    const futureJoinerId = 'EMP_BOUND';
    const rBound = await callApi(employeesHandler, {
      token: adminToken,
      body: {
        action: 'create',
        payload: {
          employeeId: futureJoinerId,
          fullName: 'Boundary Emp',
          joiningDate: addDaysIso(istToday, 10),
          initialPassword: 'BoundPass#2026!',
        },
      },
    });
    assert.equal(rBound.statusCode, 201);
    const boundLogin = await callApi(loginHandler, {
      body: { companyCode: cid, loginId: futureJoinerId, password: 'BoundPass#2026!' },
    });
    const boundToken = await exchangeCustomTokenForIdToken(boundLogin.body.customToken);

    const punchPreJoin = await callApi(punchHandler, {
      token: boundToken,
      body: {
        action: 'check-in',
        location: { latitude: 12.9516, longitude: 80.141, accuracy: 20, locationType: 'Office' },
      },
    });
    assert.equal(punchPreJoin.statusCode, 400);

    const leavePreJoin = await callApi(approvalsHandler, {
      token: boundToken,
      body: {
        action: 'submit_leave',
        category: 'Leave',
        leaveType: 'Casual Leave',
        fromDate: futureWorkingDay,
        toDate: futureWorkingDay,
        reason: 'Before joining date',
      },
    });
    assert.equal(leavePreJoin.statusCode, 400);

    // Claim expense outside joining/relieving dates rejected
    const claimPreJoin = await callApi(submitClaimHandler, {
      token: boundToken,
      body: {
        action: 'submit',
        claimMonthKey: istToday.slice(0, 7),
        visits: [
          {
            id: 'V1',
            customerName: 'Client X',
            siteLocation: 'Chennai',
            travelScope: 'Local',
            startDate: istToday,
            endDate: istToday,
            expenses: [
              {
                id: 'E1',
                category: 'own_bike',
                date: istToday,
                kilometres: 10,
                paymentSource: 'personal',
              },
            ],
          },
        ],
      },
    });
    assert.equal(claimPreJoin.statusCode, 400);

    // 4. Report & Calendar Post-Relieving date boundary enforcement
    const empWithRelieve = {
      id: 'EMP_REL',
      employeeId: 'EMP_REL',
      fullName: 'Relieved Staff',
      department: 'Lab',
      designation: 'Eng',
      joiningDate: '2026-12-01',
      relievingDate: '2026-12-04',
      status: 'Inactive',
    };
    const relAttendanceHistory = [
      { id: 'ATT1', employeeId: 'EMP_REL', date: '2026-12-01', dayName: 'Tue', checkIn: '09:00 AM', checkOut: '05:30 PM', workingHours: '8h 30m', workingMinutes: 510, status: 'Present', location: 'HQ' },
      { id: 'ATT2', employeeId: 'EMP_REL', date: '2026-12-02', dayName: 'Wed', checkIn: '09:00 AM', checkOut: '05:30 PM', workingHours: '8h 30m', workingMinutes: 510, status: 'Present', location: 'HQ' },
      { id: 'ATT3', employeeId: 'EMP_REL', date: '2026-12-03', dayName: 'Thu', checkIn: '09:00 AM', checkOut: '05:30 PM', workingHours: '8h 30m', workingMinutes: 510, status: 'Present', location: 'HQ' },
      { id: 'ATT4', employeeId: 'EMP_REL', date: '2026-12-04', dayName: 'Fri', checkIn: '09:00 AM', checkOut: '05:30 PM', workingHours: '8h 30m', workingMinutes: 510, status: 'Present', location: 'HQ' },
    ];
    const decReport = monthlyReport.calculateEmployeeMonthlyAttendance(
      empWithRelieve,
      2026,
      11, // December
      [],
      [],
      relAttendanceHistory,
      new Date('2026-12-14T10:00:00Z'),
      { holidays: [], weeklyOffDays: [0, 6] }
    );
    assert.equal(decReport.totalWorkingDays, 4, 'Post-relieving days Dec 7-14 must NOT inflate workingDays');
    assert.equal(decReport.daysAbsent, 0, 'Post-relieving days must NOT count as Absent');
    const postRelievingDay = decReport.dailyRecords.find((d) => d.date === '2026-12-07');
    assert.equal(postRelievingDay?.status, 'Not Applicable');
    assert.ok(postRelievingDay?.notes?.includes('After relieving date'));

    const decCal = empCal.computeEmployeeMonthCalendar(
      empWithRelieve,
      2026,
      11,
      relAttendanceHistory,
      [],
      [],
      new Date('2026-12-14T10:00:00Z'),
      { holidays: [], weeklyOffDays: [0, 6] }
    );
    assert.equal(decCal.totalWorkingDays, 4);
    assert.equal(decCal.absentDays, 0);
    assert.equal(decCal.cells.find((c) => c.day === 7)?.subLabel, 'Post-Relieving');

    // 5. Leave-vs-Attendance Mutual Exclusion (both directions + regularization)
    // Case A: Employee applies leave for futureWorkingDay, Manager approves using lowercase DB managerEmployeeId -> approved!
    const applyL = await callApi(approvalsHandler, {
      token: empToken,
      body: {
        action: 'submit_leave',
        category: 'Leave',
        leaveType: 'Casual Leave',
        fromDate: futureWorkingDay,
        toDate: futureWorkingDay,
        reason: 'Scheduled leave day',
      },
    });
    assert.equal(applyL.statusCode, 200);
    const approveL = await callApi(approvalsHandler, {
      token: mgrToken,
      body: { entity: 'leave', requestId: applyL.body.request.id, decision: 'Approved' },
    });
    assert.equal(approveL.statusCode, 200, 'Normalized manager scope allows approval even if DB managerEmployeeId was lowercase/padded');

    // Case B: Employee attempts regularization on an Approved full-day leave date (using pastWorkingDay leave)
    const applyPastL = await callApi(approvalsHandler, {
      token: empToken,
      body: {
        action: 'submit_leave',
        category: 'Leave',
        leaveType: 'Casual Leave',
        fromDate: pastWorkingDay,
        toDate: pastWorkingDay,
        reason: 'Approved past leave',
      },
    });
    assert.equal(applyPastL.statusCode, 200);
    assert.equal(
      (
        await callApi(approvalsHandler, {
          token: mgrToken,
          body: { entity: 'leave', requestId: applyPastL.body.request.id, decision: 'Approved' },
        })
      ).statusCode,
      200
    );

    const regOverLeave = await callApi(approvalsHandler, {
      token: empToken,
      body: {
        action: 'submit_regularization',
        date: pastWorkingDay,
        punchType: 'Missed Check In',
        requestedCheckIn: '09:00 AM',
        requestedCheckOut: '05:30 PM',
        reason: 'Conflicting regularization attempt',
      },
    });
    assert.equal(regOverLeave.statusCode, 409, 'Regularization over Approved leave must be rejected with 409');

    // Case C: Employee punches today (works on istToday) -> full-day leave over istToday MUST be rejected!
    // First clear any leave covering istToday, punch in today (ensure istToday is not blocked by leave)
    const punchToday = await callApi(punchHandler, {
      token: empToken,
      body: {
        action: 'check-in',
        location: { latitude: 12.9516, longitude: 80.141, accuracy: 15, locationType: 'Office' },
      },
    });
    assert.equal(punchToday.statusCode, 200);

    const leaveOverPunch = await callApi(approvalsHandler, {
      token: empToken,
      body: {
        action: 'submit_leave',
        category: 'Leave',
        leaveType: 'Casual Leave',
        fromDate: istToday,
        toDate: istToday,
        reason: 'Full day leave conflict with today punch',
      },
    });
    assert.equal(leaveOverPunch.statusCode, 409, 'Full-day leave on worked punch date must be rejected with 409');

    // Case D: Seed Approved full-day leave for istToday on EMP_BOUND (set joiningDate to past first) -> check-in blocked!
    await db.doc(`companies/${cid}/employees/EMP_BOUND`).update({ joiningDate: '2026-01-01' });
    await db.doc(`companies/${cid}/leave_requests/LR_BLOCK_PUNCH`).set({
      id: 'LR_BLOCK_PUNCH',
      companyId: cid,
      employeeId: futureJoinerId,
      category: 'Leave',
      leaveType: 'Casual Leave',
      fromDate: istToday,
      toDate: istToday,
      days: 1,
      status: 'Approved',
    });
    const punchBlockedByLeave = await callApi(punchHandler, {
      token: boundToken,
      body: {
        action: 'check-in',
        location: { latitude: 12.9516, longitude: 80.141, accuracy: 15, locationType: 'Office' },
      },
    });
    assert.equal(punchBlockedByLeave.statusCode, 409, 'Attendance punch on Approved full-day leave date must be rejected with 409');

    // Case E: Unused unused future dates sanity check for regularizations vs leave approval race guard
    const preApplyFuture = await callApi(approvalsHandler, {
      token: empToken,
      body: {
        action: 'submit_leave',
        category: 'Leave',
        leaveType: 'Casual Leave',
        fromDate: futureWorkingDay2,
        toDate: futureWorkingDay2,
        reason: 'Pending leave before attendance inserted',
      },
    });
    assert.equal(preApplyFuture.statusCode, 200);
    // Simulate attendance recorded on futureWorkingDay2 before manager approves
    await db.doc(`companies/${cid}/attendance/EMP_P1B_${futureWorkingDay2}`).set({
      id: `EMP_P1B_${futureWorkingDay2}`,
      companyId: cid,
      employeeId: 'EMP_P1B',
      date: futureWorkingDay2,
      checkIn: '09:00 AM',
      status: 'Present',
    });
    const approveConflict = await callApi(approvalsHandler, {
      token: mgrToken,
      body: { entity: 'leave', requestId: preApplyFuture.body.request.id, decision: 'Approved' },
    });
    assert.equal(approveConflict.statusCode, 409, 'Approving pending leave when worked attendance exists must reject with 409');

    // Case F: Post-relieving date boundaries rejected server-side + regularization approval blocked over Approved full-day leave
    const relEmpId = 'EMP_REL_API';
    assert.equal(
      (
        await callApi(employeesHandler, {
          token: adminToken,
          body: {
            action: 'create',
            payload: {
              employeeId: relEmpId,
              fullName: 'Relieved Api Tester',
              role: 'employee',
              managerEmployeeId: 'MGR_P1B',
              joiningDate: '2026-01-01',
              initialPassword: 'RelApi#2026!',
            },
          },
        })
      ).statusCode,
      201
    );
    const relEmpLogin = await callApi(loginHandler, {
      body: { companyCode: cid, loginId: relEmpId, password: 'RelApi#2026!' },
    });
    const relEmpToken = await exchangeCustomTokenForIdToken(relEmpLogin.body.customToken);
    // Set relievingDate to pastWorkingDay (employee still Active for API boundary validation, relieving date already passed)
    await db.doc(`companies/${cid}/employees/${relEmpId}`).update({ relievingDate: addDaysIso(istToday, -1) });
    const punchPostRel = await callApi(punchHandler, {
      token: relEmpToken,
      body: {
        action: 'check-in',
        location: { latitude: 12.9516, longitude: 80.141, accuracy: 20, locationType: 'Office' },
      },
    });
    assert.equal(punchPostRel.statusCode, 400);
    const leavePostRel = await callApi(approvalsHandler, {
      token: relEmpToken,
      body: {
        action: 'submit_leave',
        category: 'Leave',
        leaveType: 'Casual Leave',
        fromDate: futureWorkingDay3,
        toDate: futureWorkingDay3,
        reason: 'After relieving boundary',
      },
    });
    assert.equal(leavePostRel.statusCode, 400);

    // Seed pending regularization on pastWorkingDay (already covered by Approved leave LR for EMP_P1B) -> approval blocked 409
    await db.doc(`companies/${cid}/regularization_requests/REG_RACE_CONFLICT`).set({
      id: 'REG_RACE_CONFLICT',
      companyId: cid,
      employeeId: 'EMP_P1B',
      managerEmployeeId: 'MGR_P1B',
      date: pastWorkingDay,
      requestedCheckIn: '09:00 AM',
      requestedCheckOut: '05:30 PM',
      reason: 'Race conflict reg test',
      status: 'Pending',
    });
    const regApproveConflict = await callApi(approvalsHandler, {
      token: mgrToken,
      body: { entity: 'regularization', requestId: 'REG_RACE_CONFLICT', decision: 'Approved' },
    });
    assert.equal(regApproveConflict.statusCode, 409, 'Approving regularization on Approved leave date must reject with 409');

    // 6. Verify audit trail on profile & settings updates includes complete before/after records
    const profRes = await callApi(profileUpdateHandler, {
      token: empToken,
      body: { phone: '+91 98400 22222' },
    });
    assert.equal(profRes.statusCode, 200);
    const profLogs = (
      await db
        .collection(`companies/${cid}/audit_logs`)
        .where('action', '==', 'PROFILE_UPDATED')
        .where('targetId', '==', 'EMP_P1B')
        .get()
    ).docs.map((d) => d.data());
    assert.equal(profLogs.length, 1);
    assert.equal(profLogs[0].before.phone, '+91 98400 11111');
    assert.equal(profLogs[0].after.phone, '+91 98400 22222');

    const setRes = await callApi(settingsHandler, {
      token: adminToken,
      body: {
        shiftStart: '09:15',
        shiftEnd: '17:45',
        gracePeriodMinutes: 15,
        geofenceRadiusMeters: 1500,
        autoCheckout: true,
      },
    });
    assert.equal(setRes.statusCode, 200);
    const setLogs = (
      await db
        .collection(`companies/${cid}/audit_logs`)
        .where('action', '==', 'ATTENDANCE_SETTINGS_UPDATED')
        .get()
    ).docs.map((d) => d.data());
    assert.equal(setLogs.length, 1);
    assert.equal(setLogs[0].before.geofenceRadiusMeters, 2000);
    assert.equal(setLogs[0].after.geofenceRadiusMeters, 1500);
    assert.equal(setLogs[0].after.shiftStart, '09:15');
  });

  await testEnv.cleanup();
  void FieldValue;
});
