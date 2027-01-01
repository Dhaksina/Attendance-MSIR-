import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { initializeApp as initAdminApp, getApps } from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import { getFirestore as getAdminDb } from 'firebase-admin/firestore';
import jitiFactory from 'jiti';

const jiti = jitiFactory(import.meta.url, { interopDefault: true });
const unwrapDefault = (m) => (m && typeof m === 'object' && 'default' in m ? m.default : m);

// Pure helpers & serverless handlers
const firebaseAdminLib = jiti('../api/_lib/firebaseAdmin.ts');
const geofenceLib = jiti('../src/utils/geofence.ts');
const adminEmpModule = jiti('../api/admin/employees.ts');
const punchModule = jiti('../api/attendance/punch.ts');
const loginModule = jiti('../api/auth/login.ts');

const adminEmpHandler = unwrapDefault(adminEmpModule);
const punchHandler = unwrapDefault(punchModule);
const loginHandler = unwrapDefault(loginModule);

const { resolveAdminProjectId, isEmulatorMode, sha256 } = firebaseAdminLib;
const { resolveManagerReference } = adminEmpModule;
const { validatePunchPolicyAndLocation } = punchModule;
const { verifyGeofence, isValidGpsCoordinates } = geofenceLib;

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

test('Track A Unit: Fail-closed Firebase env config & no hardcoded production fallback', () => {
  const clientSrc = fs.readFileSync('src/lib/firebase.ts', 'utf8');
  const adminSrc = fs.readFileSync('api/_lib/firebaseAdmin.ts', 'utf8');

  assert.equal(clientSrc.includes('attendancemsir'), false);
  assert.equal(clientSrc.includes('AIzaSy'), false);
  assert.equal(adminSrc.includes('attendancemsir'), false);

  // Confirm fail-closed projectId helper throws when unconfigured
  assert.throws(() => resolveAdminProjectId({}), /not configured/i);
  assert.throws(
    () => resolveAdminProjectId({ FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' }),
    /not configured/i
  );
  assert.equal(
    resolveAdminProjectId({ FIREBASE_PROJECT_ID: 'aten-staging' }),
    'aten-staging'
  );
  assert.equal(
    isEmulatorMode({ FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' }),
    true
  );
  assert.equal(isEmulatorMode({}), false);

  // Client config check in source uses explicit resolveFirebaseClientConfig without fallbacks
  assert.equal(clientSrc.includes('resolveFirebaseClientConfig'), true);
  assert.equal(clientSrc.includes('useEmulators'), false);
});

test('Track A Unit: GPS coordinate validation, geofence & Client On-Site bypass closed', () => {
  // Frontend geofence guard against NaN / (0,0) / out-of-range
  assert.equal(isValidGpsCoordinates(NaN, 80.141), false);
  assert.equal(isValidGpsCoordinates(0, 0), false);
  assert.equal(verifyGeofence(NaN, 80.141).isWithin, false);
  assert.equal(verifyGeofence(0, 0).isWithin, false);
  assert.equal(verifyGeofence(0, 0).isValid, false);
  assert.equal(verifyGeofence(12.9516, 80.141).isWithin, true);

  const tenantGeofencePolicy = {
    geofencePolicy: {
      officeLatitude: 12.9516,
      officeLongitude: 80.141,
      geofenceRadiusMeters: 200,
      maxGpsAccuracyMeters: 200,
      allowRestrictedFieldWork: false,
    },
  };

  // Restricted employee cannot bypass geofence using Client On-Site or Field Work
  assert.throws(
    () =>
      validatePunchPolicyAndLocation({
        location: { latitude: 12.9815, longitude: 79.9723, locationType: 'Client On-Site', accuracy: 20 },
        empData: { geofenceEnabled: true, fieldWorkAuthorized: false },
        policyVersion: tenantGeofencePolicy,
      }),
    (err) => err?.statusCode === 403 && /not authorized|Unauthorized/i.test(err.message)
  );

  // Office punch outside configured tenant geofence is rejected with 403
  assert.throws(
    () =>
      validatePunchPolicyAndLocation({
        location: { latitude: 12.9815, longitude: 79.9723, locationType: 'Office', accuracy: 20 },
        empData: { geofenceEnabled: true },
        policyVersion: tenantGeofencePolicy,
      }),
    (err) => err?.statusCode === 403 && /outside/i.test(err.message)
  );

  assert.throws(
    () =>
      validatePunchPolicyAndLocation({
        location: { latitude: 12.9516, longitude: 80.141, locationType: 'Work From Home', accuracy: 20 },
        empData: { geofenceEnabled: true },
        policyVersion: tenantGeofencePolicy,
      }),
    (err) => err?.statusCode === 403
  );

  // Preset or manual coordinate source must be rejected for everyone
  assert.throws(
    () =>
      validatePunchPolicyAndLocation({
        location: {
          latitude: 12.9516,
          longitude: 80.141,
          locationType: 'Client On-Site',
          source: 'Manual Pinpoint',
          accuracy: 15,
        },
        empData: { geofenceEnabled: false },
        policyVersion: tenantGeofencePolicy,
      }),
    (err) => err?.statusCode === 400
  );

  assert.throws(
    () =>
      validatePunchPolicyAndLocation({
        location: {
          latitude: 12.9516,
          longitude: 80.141,
          locationType: 'Office',
          isPresetCoordinates: true,
          accuracy: 15,
        },
        empData: { geofenceEnabled: true },
        policyVersion: tenantGeofencePolicy,
      }),
    (err) => err?.statusCode === 400
  );

  // Bad accuracy rejected
  assert.throws(
    () =>
      validatePunchPolicyAndLocation({
        location: { latitude: 12.9516, longitude: 80.141, locationType: 'Office', accuracy: 9500 },
        empData: { geofenceEnabled: true },
        policyVersion: tenantGeofencePolicy,
      }),
    (err) => err?.statusCode === 400
  );

  // Authorized field-work employee with live GPS succeeds
  const fieldOk = validatePunchPolicyAndLocation({
    location: {
      latitude: 12.9815,
      longitude: 79.9723,
      locationType: 'Client On-Site',
      source: 'GPS (High Accuracy)',
      accuracy: 18,
    },
    empData: { geofenceEnabled: true, fieldWorkAuthorized: true },
    policyVersion: tenantGeofencePolicy,
  });
  assert.equal(fieldOk.isWithin, false);
  assert.equal(fieldOk.isFieldAuthorized, true);
  assert.equal(fieldOk.locationType, 'Client On-Site');
});

test('Track A Unit: CSV Manager ID and Full Name resolution helper', () => {
  const pool = [
    { employeeId: 'M1001', fullName: 'Dr. S. Narayanan', designation: 'Technical Director', status: 'Active' },
    { employeeId: 'M1002', fullName: 'Karthick K', designation: 'Operations Head', status: 'Active' },
    { employeeId: 'M1003', fullName: 'Ravi Kumar', designation: 'Thermal Lead', status: 'Active' },
    { employeeId: 'M1004', fullName: 'Ravi Kumar', designation: 'Mass Lead', status: 'Active' },
    { employeeId: 'M1005', fullName: 'Former Lead', designation: 'Lead', status: 'Inactive' },
  ];

  // Match by Employee ID (case-insensitive)
  assert.equal(resolveManagerReference('m1001', pool, 'EMP1').resolvedId, 'M1001');
  // Match by Full Name (case-insensitive + extra spaces)
  assert.equal(resolveManagerReference('  karthick   k ', pool, 'EMP1').resolvedId, 'M1002');
  // Match by exported "Name (Designation)"
  assert.equal(resolveManagerReference('Karthick K (Operations Head)', pool, 'EMP1').resolvedId, 'M1002');
  // Ambiguous duplicate manager full name produces error
  assert.ok(resolveManagerReference('Ravi Kumar', pool, 'EMP1').error?.includes('Multiple active managers'));
  // Inactive manager rejected
  assert.ok(resolveManagerReference('Former Lead', pool, 'EMP1').error?.includes('Inactive'));
  // Unrecognized manager rejected
  assert.ok(resolveManagerReference('Unknown Person', pool, 'EMP1').error?.includes('not found'));
});

test('Track A Unit: UI callers handle async rejections, relieving workflow & non-spoofable GPS modal', () => {
  const callersToCheck = [
    'src/components/attendance/AttendanceCard.tsx',
    'src/components/attendance/LocationMarkingModal.tsx',
    'src/components/navigation/MobileNav.tsx',
    'src/pages/LeaveManagementPage.tsx',
    'src/components/attendance/RegularizationModal.tsx',
    'src/pages/AdminApprovalsPage.tsx',
    'src/pages/ManagerDashboardPage.tsx',
    'src/pages/ProfilePage.tsx',
    'src/pages/AdminDashboardPage.tsx',
    'src/pages/EmployeeManagementPage.tsx',
  ];

  for (const file of callersToCheck) {
    const src = fs.readFileSync(file, 'utf8');
    assert.equal(src.includes('catch ('), true, `${file} should catch async rejections`);
  }

  // Ensure Leave & Regularization modals no longer wrap submissions in unawaited setTimeout
  assert.equal(
    fs.readFileSync('src/pages/LeaveManagementPage.tsx', 'utf8').includes('await applyLeave('),
    true
  );
  assert.equal(
    fs.readFileSync('src/components/attendance/RegularizationModal.tsx', 'utf8').includes('await applyRegularization('),
    true
  );

  // Ensure Relieving workflow copy & relievingDate are present instead of permanent delete
  const empPageSrc = fs.readFileSync('src/pages/EmployeeManagementPage.tsx', 'utf8');
  assert.equal(empPageSrc.includes('Delete Employee Profile'), false);
  assert.equal(empPageSrc.includes('permanently delete'), false);
  assert.equal(empPageSrc.includes('Deactivate &amp; Relieve Employee'), true);
  assert.equal(empPageSrc.includes('Official Relieving Date'), true);

  // Ensure LocationMarkingModal has zero hardcoded client preset coordinates & enforces live GPS
  const modalSrc = fs.readFileSync('src/components/attendance/LocationMarkingModal.tsx', 'utf8');
  assert.equal(modalSrc.includes("source: 'Manual Pinpoint'"), false);
  assert.equal(modalSrc.includes("source: 'Office Geofence'"), false);
  assert.equal(modalSrc.includes('12.9815'), false);
  assert.equal(modalSrc.includes('77.8253'), false);
  assert.equal(modalSrc.includes('isBlockedByPolicy'), true);

  // Ensure BulkEmployeeUploadModal surfaces per-row errors
  const bulkSrc = fs.readFileSync('src/components/common/BulkEmployeeUploadModal.tsx', 'utf8');
  assert.equal(bulkSrc.includes('importSummary.errors'), true);
  assert.equal(bulkSrc.includes('parseErrors'), true);
});

test('Track A Integration (Emulator): CSV Bulk Import Manager Resolution, Relieving Date & Server Punch Policy', async (t) => {
  const PROJECT_ID = process.env.GCLOUD_PROJECT || process.env.FIREBASE_PROJECT_ID || 'demo-aten-test';
  process.env.FIREBASE_PROJECT_ID = PROJECT_ID;
  process.env.GCLOUD_PROJECT = PROJECT_ID;

  const fsHostPort = (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080').split(':');
  const testEnv = await initializeTestEnvironment({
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

  // Scope cleanup strictly to TRACKA tenant so concurrent/shared suites never race
  const COMPANY_ID = 'TRACKA';
  const trackaTestIds = ['ADMIN', 'EMP_FIELD', 'M_MEERA', 'EMP_RESTRICTED', 'EMP_BAD_MGR'];
  const trackaTestIps = ['10.1.0.1', '10.1.0.2', '10.1.0.3'];

  await testEnv.withSecurityRulesDisabled(async () => {
    const authUidsToDelete = new Set();

    const existingAuthMaps = await adminDb
      .collection('sys_auth_directory')
      .where('companyId', '==', COMPANY_ID)
      .get();
    for (const d of existingAuthMaps.docs) {
      const uid = d.data()?.authUid;
      if (typeof uid === 'string' && uid) authUidsToDelete.add(uid);
      await d.ref.delete();
    }
    for (const empId of trackaTestIds) {
      const mapRef = adminDb.doc(`sys_auth_directory/${COMPANY_ID}__${empId}`);
      const mapSnap = await mapRef.get();
      if (mapSnap.exists) {
        const uid = mapSnap.data()?.authUid;
        if (typeof uid === 'string' && uid) authUidsToDelete.add(uid);
        await mapRef.delete();
      }
    }

    const existingEmps = await adminDb.collection(`companies/${COMPANY_ID}/employees`).get();
    for (const d of existingEmps.docs) {
      const uid = d.data()?.authUid;
      if (typeof uid === 'string' && uid) authUidsToDelete.add(uid);
      await d.ref.delete();
    }

    const existingAttendance = await adminDb.collection(`companies/${COMPANY_ID}/attendance`).get();
    for (const d of existingAttendance.docs) await d.ref.delete();

    const existingLeaveBalances = await adminDb.collection(`companies/${COMPANY_ID}/leave_balances`).get();
    for (const d of existingLeaveBalances.docs) await d.ref.delete();

    for (const ip of trackaTestIps) {
      await adminDb.doc(`sys_rate_limits/ip_${sha256(ip)}`).delete();
    }
    for (const empId of trackaTestIds) {
      await adminDb.doc(`sys_rate_limits/acct_${sha256(`${COMPANY_ID}__${empId}`)}`).delete();
    }

    for (const uid of authUidsToDelete) {
      try {
        await adminAuth.deleteUser(uid);
      } catch {}
    }
  });

  const adminEmail = 'u.tracka.admin@auth.atenhr.invalid';
  try {
    const existingAdmin = await adminAuth.getUserByEmail(adminEmail);
    await adminAuth.deleteUser(existingAdmin.uid);
  } catch {}

  const adminAuthUser = await adminAuth.createUser({
    email: adminEmail,
    password: 'AdminTrackA#1',
    displayName: 'TRACKA Admin',
  });
  await adminAuth.setCustomUserClaims(adminAuthUser.uid, {
    companyId: COMPANY_ID,
    employeeId: 'ADMIN',
    role: 'admin',
    authVersion: 1,
  });
  await adminDb.doc(`companies/${COMPANY_ID}`).set({
    companyId: COMPANY_ID,
    companyCode: COMPANY_ID,
    companyName: 'TRACKA Test',
    packageType: 'HRMS Standard',
    claimsEnabled: false,
    status: 'Active',
  });
  await adminDb.doc(`companies/${COMPANY_ID}/settings/attendance`).set({
    graceCutoffMinutes: 9 * 60 + 10,
    officeLatitude: 12.9516,
    officeLongitude: 80.141,
    geofenceRadiusMeters: 2000,
    maxGpsAccuracyMeters: 2000,
    allowRestrictedFieldWork: false,
  });
  await adminDb.doc(`sys_auth_directory/${COMPANY_ID}__ADMIN`).set({
    companyId: COMPANY_ID,
    loginId: 'ADMIN',
    employeeId: 'ADMIN',
    authUid: adminAuthUser.uid,
    internalAuthEmail: adminEmail,
    role: 'admin',
    authVersion: 1,
  });
  await adminDb.doc(`companies/${COMPANY_ID}/employees/ADMIN`).set({
    id: 'ADMIN',
    companyId: COMPANY_ID,
    employeeId: 'ADMIN',
    authUid: adminAuthUser.uid,
    role: 'admin',
    fullName: 'TRACKA Administrator',
    status: 'Active',
    geofenceEnabled: false,
  });

  const loginRes = await callApi(loginHandler, {
    body: { companyCode: COMPANY_ID, loginId: 'admin', password: 'AdminTrackA#1' },
    ip: '10.1.0.1',
  });
  assert.equal(loginRes.statusCode, 200);
  const adminToken = await exchangeCustomTokenForIdToken(loginRes.body.customToken);

  await t.test('Bulk import resolves manager names, skips invalid manager without orphaned auth user, and returns per-row errors', async () => {
    const bulkRes = await callApi(adminEmpHandler, {
      token: adminToken,
      body: {
        action: 'bulk_import',
        employees: [
          {
            employeeId: 'EMP_FIELD',
            fullName: 'Field Engineer',
            role: 'employee',
            managerEmployeeId: 'Meera Nair', // Manager name resolved from manager created in same batch!
            geofenceEnabled: false,
            fieldWorkAuthorized: true,
            initialPassword: 'FieldPass#1',
          },
          {
            employeeId: 'M_MEERA',
            fullName: 'Meera Nair',
            role: 'manager',
            isManager: true,
            designation: 'Field Operations Manager',
            initialPassword: 'MgrMeera#1',
          },
          {
            employeeId: 'EMP_RESTRICTED',
            fullName: 'Lab Restricted Staff',
            role: 'employee',
            managerEmployeeId: 'M_MEERA',
            joiningDate: '2026-01-01',
            geofenceEnabled: true,
            initialPassword: 'LabPass#1',
          },
          {
            employeeId: 'EMP_BAD_MGR',
            fullName: 'Bad Manager Link',
            role: 'employee',
            managerEmployeeId: 'NonExistent Boss',
          },
        ],
      },
    });

    assert.equal(bulkRes.statusCode, 200);
    assert.equal(bulkRes.body.created.length, 3);
    assert.equal(bulkRes.body.errors.length, 1);
    assert.equal(bulkRes.body.errors[0].employeeId, 'EMP_BAD_MGR');
    assert.ok(bulkRes.body.errors[0].reason.includes('NonExistent Boss'));

    const fieldSnap = await adminDb.doc(`companies/${COMPANY_ID}/employees/EMP_FIELD`).get();
    assert.equal(fieldSnap.data()?.managerEmployeeId, 'M_MEERA');
    assert.ok(String(fieldSnap.data()?.manager).includes('Meera Nair'));

    // Ensure no orphaned auth mapping was created for failed row
    const badMapSnap = await adminDb.doc(`sys_auth_directory/${COMPANY_ID}__EMP_BAD_MGR`).get();
    assert.equal(badMapSnap.exists, false);
  });

  await t.test('Client On-Site bypass rejected for restricted employee; live GPS allowed for field-authorized', async () => {
    const labLogin = await callApi(loginHandler, {
      body: { companyCode: COMPANY_ID, loginId: 'EMP_RESTRICTED', password: 'LabPass#1' },
      ip: '10.1.0.2',
    });
    const labToken = await exchangeCustomTokenForIdToken(labLogin.body.customToken);

    const fieldLogin = await callApi(loginHandler, {
      body: { companyCode: COMPANY_ID, loginId: 'EMP_FIELD', password: 'FieldPass#1' },
      ip: '10.1.0.3',
    });
    const fieldToken = await exchangeCustomTokenForIdToken(fieldLogin.body.customToken);

    // Restricted user tries Client On-Site at Hyundai preset -> 403
    const bypassAttempt = await callApi(punchHandler, {
      token: labToken,
      body: {
        action: 'check-in',
        location: {
          latitude: 12.9815,
          longitude: 79.9723,
          locationType: 'Client On-Site',
          source: 'GPS (High Accuracy)',
          accuracy: 15,
        },
      },
    });
    assert.equal(bypassAttempt.statusCode, 403);

    // Restricted user tries preset source even inside HQ -> 400
    const presetSourceAttempt = await callApi(punchHandler, {
      token: labToken,
      body: {
        action: 'check-in',
        location: {
          latitude: 12.9516,
          longitude: 80.141,
          locationType: 'Office',
          source: 'Office Geofence',
          accuracy: 12,
        },
      },
    });
    assert.equal(presetSourceAttempt.statusCode, 400);

    // Authorized field user checks in at client site with live GPS -> 200
    await adminDb.doc(`companies/${COMPANY_ID}/employees/EMP_FIELD`).update({ fieldWorkAuthorized: true });
    const validFieldPunch = await callApi(punchHandler, {
      token: fieldToken,
      body: {
        action: 'check-in',
        location: {
          latitude: 12.9815,
          longitude: 79.9723,
          locationType: 'Client On-Site',
          source: 'GPS (High Accuracy)',
          accuracy: 18,
          siteName: 'Hyundai Plant 2',
        },
      },
    });
    assert.equal(validFieldPunch.statusCode, 200);
    assert.equal(validFieldPunch.body.record.locationData.locationType, 'Client On-Site');
    assert.equal(validFieldPunch.body.record.locationData.isWithinGeofence, false);
    assert.equal(validFieldPunch.body.record.locationData.policyCompliant, true);
  });

  await t.test('Deactivate / Relieve workflow stores relievingDate, revokes auth, and supports reactivation', async () => {
    const badDateRes = await callApi(adminEmpHandler, {
      token: adminToken,
      body: {
        action: 'set_status',
        payload: { employeeId: 'EMP_RESTRICTED', status: 'Inactive', relievingDate: '20-12-2026' },
      },
    });
    assert.equal(badDateRes.statusCode, 400);

    const relieveRes = await callApi(adminEmpHandler, {
      token: adminToken,
      body: {
        action: 'set_status',
        payload: {
          employeeId: 'EMP_RESTRICTED',
          status: 'Inactive',
          relievingDate: '2026-12-20',
          relieveReason: 'Resignation (Notice Period Served)',
          relieveNotes: 'All lab badges returned',
        },
      },
    });
    assert.equal(relieveRes.statusCode, 200);
    assert.equal(relieveRes.body.status, 'Inactive');
    assert.equal(relieveRes.body.relievingDate, '2026-12-20');

    const empSnap = await adminDb.doc(`companies/${COMPANY_ID}/employees/EMP_RESTRICTED`).get();
    assert.equal(empSnap.data()?.status, 'Inactive');
    assert.equal(empSnap.data()?.relievingDate, '2026-12-20');
    assert.equal(empSnap.data()?.relieveReason, 'Resignation (Notice Period Served)');

    // Reactivating clears relievingDate cleanly
    const reactivateRes = await callApi(adminEmpHandler, {
      token: adminToken,
      body: {
        action: 'set_status',
        payload: { employeeId: 'EMP_RESTRICTED', status: 'Active' },
      },
    });
    assert.equal(reactivateRes.statusCode, 200);
    assert.equal(reactivateRes.body.relievingDate, null);
  });

  await testEnv.cleanup();
});
