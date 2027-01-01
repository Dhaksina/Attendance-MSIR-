import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { assertFails, assertSucceeds, initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { collection, doc, getDoc, getDocs, query, where } from 'firebase/firestore';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const {
  resolvePolicyPublishConflictGuidance,
  resolveShiftAssignmentErrorMessage,
} = jiti('../src/utils/attendancePolicyV2.ts');
const employeesHandler = jiti('../api/admin/employees.ts').default;
const { getAdminAuth, getAdminDb } = jiti('../api/_lib/firebaseAdmin.ts');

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

function createReq({ method = 'POST', url = '/', token = null, query = {}, body = {} }) {
  return {
    method,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    query,
    body,
  };
}

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    status(c) {
      this.statusCode = c;
      return this;
    },
    json(b) {
      this.body = b;
      return this;
    },
    send(b) {
      this.body = typeof b === 'string' ? JSON.parse(b) : b;
      return this;
    },
    setHeader(k, v) {
      this.headers[k] = v;
    },
  };
}

test('PRH-2 Stage 2 Unit: PRH-1 409 error UX guidance and tenant-neutral geofence fallback checks', () => {
  // 1. Structured 409 error code UX
  const inUse = resolvePolicyPublishConflictGuidance(
    'SHIFT_IN_USE_BY_ACTIVE_ASSIGNMENTS',
    'Cannot remove shift EVE.'
  );
  assert.equal(inUse.title, 'Shift In Use by Active Assignments');
  assert.match(inUse.guidance, /Employee Management/i);
  assert.equal(inUse.showReloadButton, false);

  const changeConflict = resolvePolicyPublishConflictGuidance(
    'SHIFT_CHANGE_CONFLICT',
    'Shift DAY overlaps EVE.'
  );
  assert.equal(changeConflict.title, 'Shift Timing or Cap Conflict');
  assert.match(changeConflict.guidance, /shift timings|daily shift cap/i);
  assert.equal(changeConflict.showReloadButton, false);

  const assignConflict = resolvePolicyPublishConflictGuidance(
    'SHIFT_ASSIGNMENT_CONFLICT',
    'Assignments changed.'
  );
  assert.equal(assignConflict.title, 'Concurrent Shift Assignment Update');
  assert.equal(assignConflict.showReloadButton, true);

  const versionConflict = resolvePolicyPublishConflictGuidance(
    'POLICY_VERSION_CONFLICT',
    'Stale version.'
  );
  assert.equal(versionConflict.title, 'Policy Version Conflict (HTTP 409)');
  assert.equal(versionConflict.showReloadButton, true);

  const fvMsg = resolveShiftAssignmentErrorMessage(
    'TOO_MANY_FUTURE_POLICY_VERSIONS',
    'More than 50 future versions.'
  );
  assert.match(fvMsg, /Effective To/i);
  assert.equal(resolveShiftAssignmentErrorMessage(null, ''), 'Failed to save shift assignment.');

  // 2. Tenant-neutral geofence fallback verification across modified files
  for (const filePath of [
    'api/admin/employees.ts',
    'src/components/common/BulkEmployeeUploadModal.tsx',
    'src/pages/ProfilePage.tsx',
  ]) {
    const content = fs.readFileSync(filePath, 'utf8');
    assert.equal(
      /Chromepet|Science & Industrial Resources/i.test(content),
      false,
      `${filePath} must not contain Chromepet or Science & Industrial Resources fallback strings`
    );
  }
});

test(
  'PRH-2 Stage 2 Emulator: settings/attendance_migration is Company Admin read-only, cross-tenant denied, other settings preserved, and toggle_geofence is tenant-neutral',
  { skip: !EMULATOR_READY },
  async () => {
    const [fsHost, fsPort] = String(process.env.FIRESTORE_EMULATOR_HOST).split(':');
    const projectId = process.env.GCLOUD_PROJECT || process.env.FIREBASE_PROJECT_ID || 'attendancemsir';
    const db = getAdminDb();
    const auth = getAdminAuth();

    const compA = `PRH2_S2_A_${Date.now()}`;
    const compB = `PRH2_S2_B_${Date.now()}`;

    await db.doc(`companies/${compA}`).set({ name: 'Tenant Alpha', status: 'Active' });
    await db.doc(`companies/${compB}`).set({ name: 'Tenant Beta', status: 'Active' });
    await db.doc(`companies/${compA}/settings/attendance_migration`).set({
      companyId: compA,
      shiftAssignmentBackfillCompleted: true,
    });
    await db.doc(`companies/${compA}/settings/attendance_policy`).set({
      companyId: compA,
      activeVersionId: 'v1',
    });
    await db.doc(`companies/${compA}/settings/attendance_policy_archive_2025`).set({
      companyId: compA,
      archiveYear: '2025',
      versions: [],
    });
    await db.doc(`companies/${compA}/employees/EMP_A1`).set({
      employeeId: 'EMP_A1',
      fullName: 'Emp A1',
      role: 'employee',
      status: 'Active',
      authUid: 'uid-emp-a',
      geofenceEnabled: false,
      assignedGeofence: 'Exempted / Flexible',
    });
    await db.doc(`companies/${compA}/employees/MGR_A1`).set({
      employeeId: 'MGR_A1',
      fullName: 'Mgr A1',
      role: 'manager',
      status: 'Active',
      authUid: 'uid-mgr-a',
    });
    const admA = await createToken(auth, `adma_s2_${Date.now()}@test.local`, {
      role: 'admin',
      companyId: compA,
      employeeId: 'ADM_A',
      authVersion: 1,
    });
    await db.doc(`companies/${compA}/employees/ADM_A`).set({
      employeeId: 'ADM_A',
      fullName: 'Admin A',
      role: 'admin',
      status: 'Active',
      authUid: admA.uid,
    });
    await db.doc(`companies/${compB}/employees/ADM_B`).set({
      employeeId: 'ADM_B',
      fullName: 'Admin B',
      role: 'admin',
      status: 'Active',
      authUid: 'uid-adm-b',
    });

    // 1. Firestore Rules tests for settings/attendance_migration
    const testEnv = await initializeTestEnvironment({
      projectId,
      firestore: {
        rules: fs.readFileSync('firestore.rules', 'utf8'),
        host: fsHost,
        port: Number(fsPort),
      },
    });
    try {
      const admADb = testEnv
        .authenticatedContext(admA.uid, {
          companyId: compA,
          employeeId: 'ADM_A',
          role: 'admin',
          authVersion: 1,
        })
        .firestore();
      const mgrADb = testEnv
        .authenticatedContext('uid-mgr-a', {
          companyId: compA,
          employeeId: 'MGR_A1',
          role: 'manager',
          authVersion: 1,
        })
        .firestore();
      const empADb = testEnv
        .authenticatedContext('uid-emp-a', {
          companyId: compA,
          employeeId: 'EMP_A1',
          role: 'employee',
          authVersion: 1,
        })
        .firestore();
      const admBDb = testEnv
        .authenticatedContext('uid-adm-b', {
          companyId: compB,
          employeeId: 'ADM_B',
          role: 'admin',
          authVersion: 1,
        })
        .firestore();

      // 1-2. Employee: direct get of attendance_migration denied; unfiltered list denied; constrained archive list allowed without attendance_migration
      await assertFails(getDoc(doc(empADb, `companies/${compA}/settings/attendance_migration`)));
      await assertFails(getDocs(collection(empADb, `companies/${compA}/settings`)));
      const empArchSnap = await assertSucceeds(
        getDocs(
          query(
            collection(empADb, `companies/${compA}/settings`),
            where('archiveYear', '>=', ''),
            where('archiveYear', '<=', '\uf8ff')
          )
        )
      );
      assert.equal(empArchSnap.docs.some((d) => d.id === 'attendance_migration'), false);
      assert.equal(empArchSnap.docs.some((d) => d.id === 'attendance_policy_archive_2025'), true);

      // 3-4. Manager: direct get of attendance_migration denied; unfiltered list denied; constrained archive list allowed without attendance_migration
      await assertFails(getDoc(doc(mgrADb, `companies/${compA}/settings/attendance_migration`)));
      await assertFails(getDocs(collection(mgrADb, `companies/${compA}/settings`)));
      const mgrArchSnap = await assertSucceeds(
        getDocs(
          query(
            collection(mgrADb, `companies/${compA}/settings`),
            where('archiveYear', '>=', ''),
            where('archiveYear', '<=', '\uf8ff')
          )
        )
      );
      assert.equal(mgrArchSnap.docs.some((d) => d.id === 'attendance_migration'), false);
      assert.equal(mgrArchSnap.docs.some((d) => d.id === 'attendance_policy_archive_2025'), true);

      // 5 & 7. Company Admin: direct get of attendance_migration allowed; full settings list allowed
      await assertSucceeds(getDoc(doc(admADb, `companies/${compA}/settings/attendance_migration`)));
      const admListSnap = await assertSucceeds(getDocs(collection(admADb, `companies/${compA}/settings`)));
      assert.equal(admListSnap.docs.some((d) => d.id === 'attendance_migration'), true);

      // 8. Cross-tenant settings get and list access denied
      await assertFails(getDoc(doc(admBDb, `companies/${compA}/settings/attendance_migration`)));
      await assertFails(getDoc(doc(admBDb, `companies/${compA}/settings/attendance_policy`)));
      await assertFails(getDocs(collection(admBDb, `companies/${compA}/settings`)));
      await assertFails(
        getDocs(
          query(
            collection(admBDb, `companies/${compA}/settings`),
            where('archiveYear', '>=', ''),
            where('archiveYear', '<=', '\uf8ff')
          )
        )
      );

      // Other settings documents remain readable by active employees & managers
      await assertSucceeds(getDoc(doc(empADb, `companies/${compA}/settings/attendance_policy`)));
      await assertSucceeds(getDoc(doc(mgrADb, `companies/${compA}/settings/attendance_policy`)));
    } finally {
      await testEnv.cleanup();
    }

    // 2. toggle_geofence sets tenant-neutral 'Office Geofence' label
    const toggleRes = createMockRes();
    await employeesHandler(
      createReq({
        url: '/api/admin/employees',
        token: admA.idToken,
        body: { action: 'toggle_geofence', payload: { employeeId: 'EMP_A1', geofenceEnabled: true } },
      }),
      toggleRes
    );
    assert.equal(toggleRes.statusCode, 200);
    const updatedEmp = (await db.doc(`companies/${compA}/employees/EMP_A1`).get()).data();
    assert.equal(updatedEmp?.geofenceEnabled, true);
    assert.equal(updatedEmp?.assignedGeofence, 'Office Geofence');

    await db.recursiveDelete(db.doc(`companies/${compA}`)).catch(() => {});
    await db.recursiveDelete(db.doc(`companies/${compB}`)).catch(() => {});
  }
);
