import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const punchHandler = jiti('../api/attendance/punch.ts').default;
const { processCompanyAbsences } = jiti('../api/attendance/_absenceProcessor.ts');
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

function createReq({ method = 'POST', url = '/api/attendance/punch', token = null, query = {}, body = {} }) {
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

test(
  'Phase E2 Stage 3 (Emulator): Company Admin notifications on partial_failure & paused_for_continuation (idempotent, PII-free, tenant-isolated) + HTTP recovery',
  { skip: !EMULATOR_READY },
  async () => {
    const auth = getAdminAuth();
    const db = getAdminDb();
    const companyA = `E2S3_A_${Date.now()}`;
    const companyB = `E2S3_B_${Date.now()}`;
    const targetDate = '2026-12-10';

    await db.doc(`companies/${companyA}`).set({ name: 'Stage 3 Co A', status: 'Active' });
    await db.doc(`companies/${companyA}/settings/attendance`).set({
      timezone: 'Asia/Kolkata',
      workStartTime: '09:30',
      workEndTime: '18:30',
      shiftStart: '09:30',
      shiftEnd: '18:30',
      gracePeriodMinutes: 15,
      weeklyOffDays: [],
      holidays: [],
      attendanceGoLiveDate: '2026-01-01',
    });
    await db.doc(`companies/${companyB}`).set({ name: 'Stage 3 Co B', status: 'Active' });

    const adminA = await createToken(auth, `adma_${Date.now()}@test.local`, {
      role: 'admin',
      companyId: companyA,
      employeeId: 'ADM_A',
    });
    await db.doc(`companies/${companyA}/employees/ADM_A`).set({
      employeeId: 'ADM_A',
      fullName: 'Admin A',
      role: 'admin',
      status: 'Active',
      authUid: adminA.uid,
    });

    const adminB = await createToken(auth, `admb_${Date.now()}@test.local`, {
      role: 'admin',
      companyId: companyB,
      employeeId: 'ADM_B',
    });
    await db.doc(`companies/${companyB}/employees/ADM_B`).set({
      employeeId: 'ADM_B',
      fullName: 'Admin B',
      role: 'admin',
      status: 'Active',
      authUid: adminB.uid,
    });

    for (const empId of ['EMP_S3_1', 'EMP_S3_FAIL', 'EMP_S3_3']) {
      await db.doc(`companies/${companyA}/employees/${empId}`).set({
        employeeId: empId,
        fullName: `Sensitive Name ${empId}`,
        role: 'employee',
        status: 'Active',
        joiningDate: '2026-01-01',
      });
    }

    try {

    // 1. Partial failure run -> notifies Company A admin, zero PII, zero cross-tenant leak
    const failRun1 = await processCompanyAbsences({
      companyId: companyA,
      targetDate,
      executedBy: 'system-cron',
      actorRole: 'system',
      simulateFailureForEmployeeId: 'EMP_S3_FAIL',
    });
    assert.equal(failRun1.status, 'partial_failure');

    // Re-run partial failure on same date -> idempotent (still 1 notification for partial_failure)
    const failRun2 = await processCompanyAbsences({
      companyId: companyA,
      targetDate,
      executedBy: 'system-cron',
      actorRole: 'system',
      simulateFailureForEmployeeId: 'EMP_S3_FAIL',
    });
    assert.equal(failRun2.status, 'partial_failure');

    const notifsA = await db.collection(`companies/${companyA}/notifications`).get();
    const notifsB = await db.collection(`companies/${companyB}/notifications`).get();
    assert.equal(notifsB.size, 0, 'Other company must receive zero notifications');
    assert.equal(notifsA.size, 1, 'Repeated partial_failure on same date must be idempotent');

    const failNotif = notifsA.docs[0].data();
    assert.equal(failNotif.eventType, 'ABSENCE_PROCESSING_PARTIAL_FAILURE');
    assert.equal(failNotif.recipientUid, adminA.uid);
    assert.equal(failNotif.message.includes('EMP_S3_FAIL'), false, 'Notification must not leak employeeId');
    assert.equal(failNotif.message.includes('Sensitive Name'), false, 'Notification must not leak employee name');

    // 2. Admin triggers retry_failed via existing /api/attendance/punch endpoint -> recovers EMP_S3_FAIL
    const retryHttpRes = createMockRes();
    await punchHandler(
      createReq({
        token: adminA.idToken,
        body: { action: 'retry_failed', targetDate, retryFailedOnly: true },
      }),
      retryHttpRes
    );
    assert.equal(retryHttpRes.statusCode, 200);
    assert.equal(retryHttpRes.body?.result?.status, 'completed');
    assert.equal((await db.doc(`companies/${companyA}/attendance/EMP_S3_FAIL_${targetDate}`).get()).data()?.status, 'Absent');

    // 3. Paused for continuation run -> sends idempotent paused notification & resumes via HTTP
    const pauseDate = '2026-12-11';
    const pauseRun = await processCompanyAbsences({
      companyId: companyA,
      targetDate: pauseDate,
      executedBy: 'system-cron',
      actorRole: 'system',
      batchSize: 1,
      maxBatchesPerExecution: 1,
    });
    assert.equal(pauseRun.status, 'paused_for_continuation');

    const notifsAAfterPause = await db.collection(`companies/${companyA}/notifications`).get();
    const pausedNotifs = notifsAAfterPause.docs.filter(
      (d) => d.data()?.eventType === 'ABSENCE_PROCESSING_PAUSED'
    );
    assert.equal(pausedNotifs.length, 1);
    assert.equal(pausedNotifs[0].data()?.message.includes('Sensitive Name'), false);

    // Resume via HTTP endpoint until completed
    let resumeRes = createMockRes();
    for (let i = 0; i < 4; i += 1) {
      resumeRes = createMockRes();
      await punchHandler(
        createReq({
          token: adminA.idToken,
          body: { action: 'process_absences', targetDate: pauseDate },
        }),
        resumeRes
      );
      assert.equal(resumeRes.statusCode, 200);
      if (resumeRes.body?.result?.status === 'completed') break;
    }
    assert.equal(resumeRes.body?.result?.status, 'completed');
    } finally {
      await db.recursiveDelete(db.doc(`companies/${companyA}`)).catch(() => {});
      await db.recursiveDelete(db.doc(`companies/${companyB}`)).catch(() => {});
    }
  }
);

test('Phase E2 Stage 3 Unit: SettingsPage recovery controls, authApi wiring & duplicate-click protection', () => {
  const root = process.cwd();
  const authApiSrc = fs.readFileSync(path.join(root, 'src/services/authApi.ts'), 'utf8');
  const settingsSrc = fs.readFileSync(path.join(root, 'src/pages/SettingsPage.tsx'), 'utf8');

  assert.ok(authApiSrc.includes("options?.action || (options?.retryFailedOnly ? 'retry_failed' : 'process_absences')"));
  assert.ok(authApiSrc.includes("...(options?.retryFailedOnly ? { retryFailedOnly: true } : {})"));

  assert.ok(settingsSrc.includes('absenceRunInFlightRef = React.useRef(false)'));
  assert.ok(settingsSrc.includes('if (absenceRunInFlightRef.current || absenceRunBusy) return;'));
  assert.ok(settingsSrc.includes("r.status === 'partial_failure'"));
  assert.ok(settingsSrc.includes('Retry Failed'));
  assert.ok(settingsSrc.includes("r.status === 'paused_for_continuation'"));
  assert.ok(settingsSrc.includes('Resume Run'));
  assert.ok(settingsSrc.includes("r.status === 'running'"));
  assert.ok(settingsSrc.includes('disabled={absenceRunBusy}'));
  assert.ok(settingsSrc.includes('fetchAbsenceProcessingRunsApi()'));
  assert.ok(settingsSrc.includes('setAbsenceRunError('));
});
