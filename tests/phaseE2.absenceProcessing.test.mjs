import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const jiti = require('jiti')(import.meta.url, { interopDefault: true });
const unwrapDefault = (m) => (m && typeof m === 'object' && 'default' in m ? m.default : m);

const punchHandler = unwrapDefault(jiti('../api/attendance/punch.ts'));
const settingsHandler = unwrapDefault(jiti('../api/admin/settings.ts'));
const { processCompanyAbsences } = jiti('../api/attendance/_absenceProcessor.ts');

const hasEmulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST);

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
    json(payload) {
      this.body = payload;
      return this;
    },
    send(payload) {
      if (typeof payload === 'string') {
        try {
          this.body = JSON.parse(payload);
        } catch {
          this.body = payload;
        }
      } else {
        this.body = payload;
      }
      return this;
    },
  };
}

async function callApi(handler, { method = 'POST', token = '', body = {}, query = {}, url = '/api/attendance/punch' } = {}) {
  const req = {
    method,
    url,
    query,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    body,
    socket: { remoteAddress: '127.0.0.1' },
  };
  const res = createMockRes();
  await handler(req, res);
  return res;
}

test(
  'Phase E2 Emulator Suite: Automatic Absence Processing — exclusions, non-overwrite, idempotency, concurrency, retry & multi-tenant cron',
  { skip: !hasEmulator && 'Firebase Emulators not active' },
  async () => {
    const adminMod = jiti('../api/_lib/firebaseAdmin.ts');
    const db = adminMod.getAdminDb();
    const auth = adminMod.getAdminAuth();

    const suffix = Date.now();
    const companyA = `E2_COMP_A_${suffix}`;
    const companyB = `E2_COMP_B_${suffix}`;

    async function seedUser(companyId, employeeId, role, extra = {}) {
      const uid = `${companyId}_${employeeId}`;
      await auth.createUser({ uid, email: `${uid.toLowerCase()}@test.local`, password: 'TestPass#2026' });
      await auth.setCustomUserClaims(uid, { companyId, employeeId, role, authVersion: 1 });
      await db.doc(`companies/${companyId}/employees/${employeeId}`).set({
        companyId,
        employeeId,
        fullName: `${employeeId} Name`,
        role,
        status: 'Active',
        authUid: uid,
        authVersion: 1,
        joiningDate: '2026-01-01',
        ...extra,
      });
      const customToken = await auth.createCustomToken(uid, { companyId, employeeId, role, authVersion: 1 });
      const res = await fetch(
        `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: customToken, returnSecureToken: true }),
        }
      );
      const data = await res.json();
      return data.idToken;
    }

    await db.doc(`companies/${companyA}`).set({ companyId: companyA, companyName: 'Company A' });
    await db.doc(`companies/${companyB}`).set({ companyId: companyB, companyName: 'Company B' });

    const adminAToken = await seedUser(companyA, 'admin', 'admin');
    const empAToken = await seedUser(companyA, 'EMP_ELIGIBLE', 'employee');
    await seedUser(companyA, 'EMP_PRESENT', 'employee');
    await seedUser(companyA, 'EMP_LEAVE', 'employee');
    await seedUser(companyA, 'EMP_REG', 'employee');
    await seedUser(companyA, 'EMP_PREJOIN', 'employee', { joiningDate: '2026-12-20' });
    await seedUser(companyA, 'EMP_RELIEVED', 'employee', { relievingDate: '2026-12-05' });
    await seedUser(companyA, 'EMP_INACTIVE', 'employee', { status: 'Inactive' });
    await seedUser(companyA, 'EMP_RETRY', 'employee');

    const adminBToken = await seedUser(companyB, 'admin', 'admin');
    await seedUser(companyB, 'EMP_B1', 'employee');

    // Configure Company A with effective-dated policy (Go-Live 2026-12-08, weeklyOff [0, 6], holiday 2026-12-09)
    const setA = await callApi(settingsHandler, {
      token: adminAToken,
      body: {
        shiftStart: '09:00',
        shiftEnd: '17:30',
        gracePeriodMinutes: 10,
        absenceProcessingDelayMinutes: 30,
        attendanceGoLiveDate: '2026-12-08',
        timezone: 'Asia/Kolkata',
        weeklyOffDays: [0, 6],
        holidays: [{ date: '2026-12-09', name: 'Company A Holiday', type: 'Company' }],
        geofenceRadiusMeters: 2000,
        autoCheckout: true,
        effectiveFrom: '2026-12-01',
        confirmRetroactive: true,
        changeReason: 'E2 test policy',
      },
    });
    assert.equal(setA.statusCode, 200);

    // Configure Company B in America/New_York with weeklyOff [0]
    const setB = await callApi(settingsHandler, {
      token: adminBToken,
      body: {
        shiftStart: '10:00',
        shiftEnd: '18:00',
        gracePeriodMinutes: 10,
        absenceProcessingDelayMinutes: 30,
        attendanceGoLiveDate: '2026-12-01',
        timezone: 'America/New_York',
        weeklyOffDays: [0],
        holidays: [],
        geofenceRadiusMeters: 1000,
        autoCheckout: false,
        effectiveFrom: '2026-12-01',
        confirmRetroactive: true,
        changeReason: 'E2 tenant B policy',
      },
    });
    assert.equal(setB.statusCode, 200);

    const targetDate = '2026-12-10'; // Thursday (valid working day for Company A)

    // Seed exclusions on targetDate (2026-12-10)
    await db.doc(`companies/${companyA}/attendance/EMP_PRESENT_${targetDate}`).set({
      companyId: companyA,
      employeeId: 'EMP_PRESENT',
      date: targetDate,
      checkIn: '08:55 AM',
      checkOut: '05:35 PM',
      status: 'Present',
      workingMinutes: 520,
    });
    await db.doc(`companies/${companyA}/leave_requests/LV_1`).set({
      companyId: companyA,
      employeeId: 'EMP_LEAVE',
      fromDate: targetDate,
      toDate: targetDate,
      leaveType: 'Casual Leave',
      status: 'Approved',
      days: 1,
    });
    await db.doc(`companies/${companyA}/regularization_requests/REG_1`).set({
      companyId: companyA,
      employeeId: 'EMP_REG',
      date: targetDate,
      status: 'Approved',
    });

    // 1. Authorization checks
    const unauth = await callApi(punchHandler, { body: { action: 'process_absences', targetDate } });
    assert.equal(unauth.statusCode, 401);

    const empDenied = await callApi(punchHandler, { token: empAToken, body: { action: 'process_absences', targetDate } });
    assert.equal(empDenied.statusCode, 403);

    const crossCompany = await callApi(punchHandler, {
      token: adminAToken,
      body: { action: 'process_absences', companyId: companyB, targetDate },
    });
    assert.equal(crossCompany.statusCode, 403);

    // 2. Exclusions: Pre-Go-Live (2026-12-07), Holiday (2026-12-09), Weekly Off (2026-12-12) mark 0 Absent
    const preGoLiveRun = await processCompanyAbsences({
      companyId: companyA,
      targetDate: '2026-12-07',
      executedBy: 'admin',
      actorRole: 'admin',
    });
    assert.equal(preGoLiveRun.markedAbsentCount, 0);

    const holidayRun = await processCompanyAbsences({
      companyId: companyA,
      targetDate: '2026-12-09',
      executedBy: 'admin',
      actorRole: 'admin',
    });
    assert.equal(holidayRun.markedAbsentCount, 0);

    const weekendRun = await processCompanyAbsences({
      companyId: companyA,
      targetDate: '2026-12-12',
      executedBy: 'admin',
      actorRole: 'admin',
    });
    assert.equal(weekendRun.markedAbsentCount, 0);

    // 3. Partial failure & retry on targetDate (simulate failure for EMP_RETRY)
    const partialRun = await processCompanyAbsences({
      companyId: companyA,
      targetDate,
      executedBy: 'admin',
      actorRole: 'admin',
      simulateFailureForEmployeeId: 'EMP_RETRY',
    });
    assert.equal(partialRun.status, 'partial_failure');
    assert.equal(partialRun.failedCount, 1);
    assert.equal(partialRun.failures[0].employeeId, 'EMP_RETRY');
    assert.equal(partialRun.markedAbsentCount, 1);
    assert.deepEqual(partialRun.markedEmployeeIds, ['EMP_ELIGIBLE']);

    // Verify Present record was NOT overwritten, and excluded employees have NO Absent doc
    const presentSnap = await db.doc(`companies/${companyA}/attendance/EMP_PRESENT_${targetDate}`).get();
    assert.equal(presentSnap.data().status, 'Present');
    for (const excludedId of ['EMP_LEAVE', 'EMP_REG', 'EMP_PREJOIN', 'EMP_RELIEVED', 'EMP_INACTIVE']) {
      const snap = await db.doc(`companies/${companyA}/attendance/${excludedId}_${targetDate}`).get();
      assert.equal(snap.exists, false, `${excludedId} must not be marked Absent`);
    }

    // 4. Retry run completes & marks EMP_RETRY only; EMP_ELIGIBLE is idempotent (already_recorded)
    const retryRun = await callApi(punchHandler, {
      token: adminAToken,
      body: { action: 'process_absences', targetDate },
    });
    assert.equal(retryRun.statusCode, 200);
    assert.equal(retryRun.body.result.status, 'completed');
    assert.equal(retryRun.body.result.markedAbsentCount, 1);
    assert.deepEqual(retryRun.body.result.markedEmployeeIds, ['EMP_RETRY']);
    assert.equal(retryRun.body.result.alreadyRecordedCount, 2); // EMP_PRESENT + EMP_ELIGIBLE

    // 5. Idempotency: repeat run marks 0
    const repeatRun = await callApi(punchHandler, {
      token: adminAToken,
      body: { action: 'process_absences', targetDate },
    });
    assert.equal(repeatRun.statusCode, 200);
    assert.equal(repeatRun.body.result.markedAbsentCount, 0);
    assert.equal(repeatRun.body.result.alreadyRecordedCount, 3);

    // 6. Concurrent runs: at most one runner proceeds, never duplicating records
    const [conc1, conc2] = await Promise.all([
      processCompanyAbsences({ companyId: companyA, targetDate: '2026-12-11', executedBy: 'c1', actorRole: 'system' }),
      processCompanyAbsences({ companyId: companyA, targetDate: '2026-12-11', executedBy: 'c2', actorRole: 'system' }),
    ]);
    const totalMarkedConc = conc1.markedAbsentCount + conc2.markedAbsentCount;
    assert.equal(totalMarkedConc, 5); // EMP_ELIGIBLE, EMP_PRESENT, EMP_LEAVE, EMP_REG, EMP_RETRY (since Dec 11 has no punches/leaves)
    assert.ok(conc1.status === 'locked' || conc2.status === 'locked' || conc1.alreadyRecordedCount > 0 || conc2.alreadyRecordedCount > 0);

    // 7. Scheduled Cron authentication (CRON_SECRET) processes Company B cleanly
    process.env.CRON_SECRET = 'test_cron_secret_e2';
    const cronRes = await callApi(punchHandler, {
      method: 'GET',
      url: '/api/attendance/process-absences',
      query: { op: 'process-absences', companyId: companyB, targetDate: '2026-12-10' },
      token: 'test_cron_secret_e2',
    });
    assert.equal(cronRes.statusCode, 200);
    assert.equal(cronRes.body.results[0].companyId, companyB);
    assert.equal(cronRes.body.results[0].markedAbsentCount, 1);
    assert.deepEqual(cronRes.body.results[0].markedEmployeeIds, ['EMP_B1']);

    // 8. Before-cutoff test on Company B's current date (shiftEnd 23:58 + 1m = 23:59 cutoff)
    await callApi(settingsHandler, {
      token: adminBToken,
      body: {
        shiftStart: '09:00',
        shiftEnd: '23:58',
        gracePeriodMinutes: 10,
        absenceProcessingDelayMinutes: 1,
        timezone: 'America/New_York',
        geofenceRadiusMeters: 1000,
        autoCheckout: false,
      },
    });
    const beforeCutoffRun = await processCompanyAbsences({
      companyId: companyB,
      executedBy: 'system-cron',
      actorRole: 'system',
    });
    assert.ok(
      beforeCutoffRun.status === 'skipped_before_cutoff' || beforeCutoffRun.cutoffMinutes === 1439
    );

    // 9. Admin run history & audit logs
    const runsRes = await callApi(punchHandler, {
      token: adminAToken,
      body: { action: 'get_absence_runs' },
    });
    assert.equal(runsRes.statusCode, 200);
    assert.ok(runsRes.body.runs.length >= 4);

    const auditSnap = await db
      .collection(`companies/${companyA}/audit_logs`)
      .where('action', '==', 'AUTO_ABSENCE_MARKED')
      .get();
    assert.ok(auditSnap.size >= 2);
  }
);
