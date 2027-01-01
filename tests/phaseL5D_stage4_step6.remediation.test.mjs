import test from 'node:test';
import assert from 'node:assert/strict';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const punchHandler = jiti('../api/attendance/punch.ts').default;
const approvalsHandler = jiti('../api/approvals/action.ts').default;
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

const VALID_LOCATION = {
  latitude: 13.0827,
  longitude: 80.2707,
  accuracy: 15,
  locationType: 'Office',
  address: 'HQ Office',
};

test(
  'L5-D.4 Step 6 Remediation (Emulator): check-in & check-out idempotency replay, different-key 409, concurrency & breaks',
  { skip: !EMULATOR_READY },
  async () => {
    const auth = getAdminAuth();
    const db = getAdminDb();
    const companyId = `COMP_IDEM_${Date.now()}`;

    await db.doc(`companies/${companyId}`).set({ name: 'Idempotency Co', status: 'Active' });
    await db.doc(`companies/${companyId}/settings/attendance`).set({
      timezone: 'Asia/Kolkata',
      workStartTime: '00:00',
      workEndTime: '23:59',
      gracePeriodMinutes: 30,
      officeLatitude: 13.0827,
      officeLongitude: 80.2707,
      geofenceRadiusMeters: 500,
      maxGpsAccuracyMeters: 200,
      allowRestrictedFieldWork: true,
      weeklyOffDays: [0],
      holidays: [],
      breakPolicy: {
        mode: 'punch_tracked',
        unpaidBreakMinutes: 30,
        minShiftMinutesForBreak: 240,
        maxBreaksPerShift: 2,
        requireLocationOnBreak: false,
      },
    });

    const emp1 = await createToken(auth, `emp1_${Date.now()}@test.local`, {
      role: 'employee',
      companyId,
      employeeId: 'EMP_IDEM_1',
    });
    await db.doc(`companies/${companyId}/employees/EMP_IDEM_1`).set({
      employeeId: 'EMP_IDEM_1',
      fullName: 'Idem Emp 1',
      role: 'employee',
      status: 'Active',
      authUid: emp1.uid,
      allowedLocationTypes: ['Office', 'Work From Home', 'Field Work', 'Client On-Site'],
    });

    // 1. Invalid idempotencyKey rejected with 400
    const badRes = createMockRes();
    await punchHandler(
      createReq({
        token: emp1.idToken,
        body: { action: 'check-in', location: VALID_LOCATION, idempotencyKey: 'bad' },
      }),
      badRes
    );
    assert.equal(badRes.statusCode, 400);
    assert.equal(badRes.body?.code, 'INVALID_IDEMPOTENCY_KEY');

    // 2. Concurrent check-in with same idempotencyKey: 1 creates, 1 replays with 200 + idempotentReplay: true
    const checkInKey = 'punch_ci_attempt_12345678';
    const rCi1 = createMockRes();
    const rCi2 = createMockRes();
    await Promise.all([
      punchHandler(
        createReq({
          token: emp1.idToken,
          body: { action: 'check-in', location: VALID_LOCATION, idempotencyKey: checkInKey },
        }),
        rCi1
      ),
      punchHandler(
        createReq({
          token: emp1.idToken,
          body: { action: 'check-in', location: VALID_LOCATION, idempotencyKey: checkInKey },
        }),
        rCi2
      ),
    ]);
    assert.equal(rCi1.statusCode, 200);
    assert.equal(rCi2.statusCode, 200);
    assert.equal([rCi1.body?.idempotentReplay === true, rCi2.body?.idempotentReplay === true].filter(Boolean).length, 1);
    assert.equal(rCi1.body?.record?.checkInIdempotencyKey, checkInKey);
    assert.equal(rCi2.body?.record?.checkInIdempotencyKey, checkInKey);
    assert.equal(rCi1.body?.record?.id, rCi2.body?.record?.id);

    // 3. Ambiguous network retry check-in with same key returns 200 + idempotentReplay: true
    const rCiRetry = createMockRes();
    await punchHandler(
      createReq({
        token: emp1.idToken,
        body: { action: 'check-in', location: VALID_LOCATION, idempotencyKey: checkInKey },
      }),
      rCiRetry
    );
    assert.equal(rCiRetry.statusCode, 200);
    assert.equal(rCiRetry.body?.idempotentReplay, true);
    assert.equal(rCiRetry.body?.record?.checkIn, rCi1.body?.record?.checkIn);

    // 4. Different key on check-in retains 409 duplicate-punch protection
    const rCiDiff = createMockRes();
    await punchHandler(
      createReq({
        token: emp1.idToken,
        body: { action: 'check-in', location: VALID_LOCATION, idempotencyKey: 'punch_ci_different_87654321' },
      }),
      rCiDiff
    );
    assert.equal(rCiDiff.statusCode, 409);

    // 5. Preserve break_start and break_end behavior
    const rBreakStart = createMockRes();
    await punchHandler(
      createReq({
        token: emp1.idToken,
        body: { action: 'break_start', idempotencyKey: 'brk_start_key_12345678' },
      }),
      rBreakStart
    );
    assert.equal(rBreakStart.statusCode, 200);

    const rBreakEnd = createMockRes();
    await punchHandler(
      createReq({
        token: emp1.idToken,
        body: { action: 'break_end', idempotencyKey: 'brk_end_key_12345678' },
      }),
      rBreakEnd
    );
    assert.equal(rBreakEnd.statusCode, 200);

    // 6. Concurrent check-out with same idempotencyKey: 1 creates, 1 replays with 200 + idempotentReplay: true
    const checkOutKey = 'punch_co_attempt_12345678';
    const rCo1 = createMockRes();
    const rCo2 = createMockRes();
    await Promise.all([
      punchHandler(
        createReq({
          token: emp1.idToken,
          body: { action: 'check-out', location: VALID_LOCATION, idempotencyKey: checkOutKey },
        }),
        rCo1
      ),
      punchHandler(
        createReq({
          token: emp1.idToken,
          body: { action: 'check-out', location: VALID_LOCATION, idempotencyKey: checkOutKey },
        }),
        rCo2
      ),
    ]);
    assert.equal(rCo1.statusCode, 200);
    assert.equal(rCo2.statusCode, 200);
    assert.equal([rCo1.body?.idempotentReplay === true, rCo2.body?.idempotentReplay === true].filter(Boolean).length, 1);
    assert.equal(rCo1.body?.record?.checkOutIdempotencyKey, checkOutKey);
    assert.equal(rCo2.body?.record?.checkOutIdempotencyKey, checkOutKey);

    // 7. Ambiguous network retry check-out with same key returns 200 + idempotentReplay: true
    const rCoRetry = createMockRes();
    await punchHandler(
      createReq({
        token: emp1.idToken,
        body: { action: 'check-out', location: VALID_LOCATION, idempotencyKey: checkOutKey },
      }),
      rCoRetry
    );
    assert.equal(rCoRetry.statusCode, 200);
    assert.equal(rCoRetry.body?.idempotentReplay, true);
    assert.equal(rCoRetry.body?.record?.checkOut, rCo1.body?.record?.checkOut);

    // 8. Different key on check-out retains 409 duplicate-punch protection
    const rCoDiff = createMockRes();
    await punchHandler(
      createReq({
        token: emp1.idToken,
        body: { action: 'check-out', location: VALID_LOCATION, idempotencyKey: 'punch_co_different_87654321' },
      }),
      rCoDiff
    );
    assert.equal(rCoDiff.statusCode, 409);
  }
);

test(
  'L5-D.4 Step 6 Remediation (Emulator): overtime self-approval blocks case and whitespace variations',
  { skip: !EMULATOR_READY },
  async () => {
    const auth = getAdminAuth();
    const db = getAdminDb();
    const companyId = `COMP_OT_NORM_${Date.now()}`;

    await db.doc(`companies/${companyId}`).set({ name: 'OT Norm Co', status: 'Active' });

    const mgr = await createToken(auth, `mgr_${Date.now()}@test.local`, {
      role: 'manager',
      companyId,
      employeeId: 'MGR_OT_1',
    });
    await db.doc(`companies/${companyId}/employees/MGR_OT_1`).set({
      employeeId: 'MGR_OT_1',
      fullName: 'OT Manager',
      role: 'manager',
      status: 'Active',
      authUid: mgr.uid,
    });
    await db.doc(`companies/${companyId}/employees/EMP_OT_2`).set({
      employeeId: 'EMP_OT_2',
      fullName: 'OT Subordinate',
      role: 'employee',
      status: 'Active',
      managerEmployeeId: 'MGR_OT_1',
    });

    const ownOtId = `ot_own_${Date.now()}`;
    await db.doc(`companies/${companyId}/overtime_requests/${ownOtId}`).set({
      id: ownOtId,
      companyId,
      employeeId: '  mgr_ot_1  ',
      employeeName: 'OT Manager',
      date: '2026-12-20',
      shiftId: 'DEFAULT',
      attendanceDocId: 'MGR_OT_1_2026-12-20',
      calculatedOvertimeMinutes: 60,
      requestedOvertimeMinutes: 60,
      netWorkedMinutes: 540,
      reason: 'Late release',
      status: 'Pending',
      appliedDate: '2026-12-20',
    });

    const resOwn = createMockRes();
    await approvalsHandler(
      createReq({
        token: mgr.idToken,
        body: {
          action: 'review_overtime',
          requestId: ownOtId,
          decision: 'Approved',
        },
      }),
      resOwn
    );
    assert.equal(resOwn.statusCode, 403);
    assert.match(String(resOwn.body?.error || ''), /Self-approval/i);

    const subOtId = `ot_sub_${Date.now()}`;
    await db.doc(`companies/${companyId}/overtime_requests/${subOtId}`).set({
      id: subOtId,
      companyId,
      employeeId: 'EMP_OT_2',
      employeeName: 'OT Subordinate',
      date: '2026-12-20',
      shiftId: 'DEFAULT',
      attendanceDocId: 'EMP_OT_2_2026-12-20',
      calculatedOvertimeMinutes: 60,
      requestedOvertimeMinutes: 60,
      netWorkedMinutes: 540,
      reason: 'Late release',
      status: 'Pending',
      appliedDate: '2026-12-20',
    });
    await db.doc(`companies/${companyId}/attendance/EMP_OT_2_2026-12-20`).set({
      companyId,
      employeeId: 'EMP_OT_2',
      date: '2026-12-20',
      status: 'Present',
      overtimeMinutes: 60,
      overtimeStatus: 'Pending',
    });

    const resSub = createMockRes();
    await approvalsHandler(
      createReq({
        token: mgr.idToken,
        body: {
          action: 'review_overtime',
          requestId: subOtId,
          decision: 'Approved',
          approvedMinutes: 60,
        },
      }),
      resSub
    );
    assert.equal(resSub.statusCode, 200);
  }
);
