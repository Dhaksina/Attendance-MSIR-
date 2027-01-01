import test from 'node:test';
import assert from 'node:assert/strict';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const settingsHandler = jiti('../api/admin/settings.ts').default;
const employeesHandler = jiti('../api/admin/employees.ts').default;
const { publishAttendancePolicyVersion, validateAttendancePolicyInput } = jiti(
  '../api/admin/_attendanceFoundation.ts'
);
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

function basePolicyPayload(overrides = {}) {
  return {
    effectiveFrom: '2026-12-01',
    changeReason: 'PRH-1 policy update test',
    confirmRetroactive: true,
    timezone: 'Asia/Kolkata',
    attendanceGoLiveDate: '2026-01-01',
    allowMultipleShiftsPerDay: true,
    maxShiftsPerEmployeePerDay: 2,
    defaultShiftId: 'DAY',
    weeklyOffDays: [0],
    holidays: [],
    geofencePolicy: {
      enforceOfficeGeofence: false,
    },
    shifts: [
      {
        shiftId: 'DAY',
        name: 'Day Shift',
        code: 'DAY',
        startTime: '09:00',
        endTime: '17:00',
        gracePeriodMinutes: 15,
        halfDayMinMinutes: 240,
        fullDayMinMinutes: 480,
        isOvernight: false,
        isDefault: true,
      },
      {
        shiftId: 'EVE',
        name: 'Evening Shift',
        code: 'EVE',
        startTime: '18:00',
        endTime: '22:00',
        gracePeriodMinutes: 10,
        halfDayMinMinutes: 120,
        fullDayMinMinutes: 240,
        isOvernight: false,
        isDefault: false,
      },
    ],
    ...overrides,
  };
}

test(
  'PRH-1 (Emulator): Removed active shift blocked, expired historical allowed, overlap blocked, valid edit allowed, concurrent race & cross-tenant isolation',
  { skip: !EMULATOR_READY },
  async () => {
    const auth = getAdminAuth();
    const db = getAdminDb();
    const compA = `PRH1_A_${Date.now()}`;
    const compB = `PRH1_B_${Date.now()}`;

    await db.doc(`companies/${compA}`).set({ name: 'PRH1 Co A', status: 'Active' });
    await db.doc(`companies/${compB}`).set({ name: 'PRH1 Co B', status: 'Active' });

    const admA = await createToken(auth, `adma_${Date.now()}@test.local`, {
      role: 'admin',
      companyId: compA,
      employeeId: 'ADM_A',
    });
    await db.doc(`companies/${compA}/employees/ADM_A`).set({
      employeeId: 'ADM_A',
      fullName: 'Admin A',
      role: 'admin',
      status: 'Active',
      authUid: admA.uid,
    });
    await db.doc(`companies/${compA}/employees/EMP_A1`).set({
      employeeId: 'EMP_A1',
      fullName: 'Emp A1',
      role: 'employee',
      status: 'Active',
    });

    const admB = await createToken(auth, `admb_${Date.now()}@test.local`, {
      role: 'admin',
      companyId: compB,
      employeeId: 'ADM_B',
    });
    await db.doc(`companies/${compB}/employees/ADM_B`).set({
      employeeId: 'ADM_B',
      fullName: 'Admin B',
      role: 'admin',
      status: 'Active',
      authUid: admB.uid,
    });
    await db.doc(`companies/${compB}/employees/EMP_B1`).set({
      employeeId: 'EMP_B1',
      fullName: 'Emp B1',
      role: 'employee',
      status: 'Active',
    });

    // Publish initial policy for Comp A (DAY + EVE) & Comp B (DAY + EVE)
    const pubA1 = createMockRes();
    await settingsHandler(
      createReq({
        url: '/api/admin/settings?op=attendance-policy',
        token: admA.idToken,
        query: { op: 'attendance-policy' },
        body: { action: 'publish', ...basePolicyPayload() },
      }),
      pubA1
    );
    assert.equal(pubA1.statusCode, 200);

    const pubB1 = createMockRes();
    await settingsHandler(
      createReq({
        url: '/api/admin/settings?op=attendance-policy',
        token: admB.idToken,
        query: { op: 'attendance-policy' },
        body: { action: 'publish', ...basePolicyPayload() },
      }),
      pubB1
    );
    assert.equal(pubB1.statusCode, 200);

    // Assign DAY + EVE to EMP_A1 (active) and EVE to EMP_B1 (active)
    for (const [empId, tok, sid] of [
      ['EMP_A1', admA.idToken, 'DAY'],
      ['EMP_A1', admA.idToken, 'EVE'],
      ['EMP_B1', admB.idToken, 'EVE'],
    ]) {
      const r = createMockRes();
      await employeesHandler(
        createReq({
          url: '/api/admin/employees?op=shift-assignments',
          token: tok,
          query: { op: 'shift-assignments' },
          body: { action: 'create', employeeId: empId, shiftId: sid, effectiveFrom: '2026-12-01' },
        }),
        r
      );
      assert.equal(r.statusCode, 200);
    }

    // Also add an EXPIRED historical assignment referencing 'OLD_SHIFT' (ended 2026-12-15)
    await db.doc(`companies/${compA}/employees/EMP_A1/shift_assignments/SA_HIST_OLD`).set({
      assignmentId: 'SA_HIST_OLD',
      companyId: compA,
      employeeId: 'EMP_A1',
      shiftId: 'OLD_SHIFT',
      effectiveFrom: '2026-10-01',
      effectiveTo: '2026-12-15',
      effectiveToSortKey: '2026-12-15',
      slotOrder: 1,
    });

    // 1. Removed active shift ('EVE') blocked with 409 SHIFT_IN_USE_BY_ACTIVE_ASSIGNMENTS
    const rmEveRes = createMockRes();
    await settingsHandler(
      createReq({
        url: '/api/admin/settings?op=attendance-policy',
        token: admA.idToken,
        query: { op: 'attendance-policy' },
        body: {
          action: 'publish',
          ...basePolicyPayload({
            effectiveFrom: '2026-12-20',
            shifts: [basePolicyPayload().shifts[0]],
          }),
        },
      }),
      rmEveRes
    );
    assert.equal(rmEveRes.statusCode, 409);
    assert.equal(rmEveRes.body?.code, 'SHIFT_IN_USE_BY_ACTIVE_ASSIGNMENTS');

    // 2. Changed shift timings creating overlap between DAY (09:00-19:00) and EVE (18:00-22:00) blocked with 409 SHIFT_CHANGE_CONFLICT
    const overlapRes = createMockRes();
    const overlappingShifts = [
      { ...basePolicyPayload().shifts[0], endTime: '19:00' },
      basePolicyPayload().shifts[1],
    ];
    await settingsHandler(
      createReq({
        url: '/api/admin/settings?op=attendance-policy',
        token: admA.idToken,
        query: { op: 'attendance-policy' },
        body: {
          action: 'publish',
          ...basePolicyPayload({
            effectiveFrom: '2026-12-20',
            shifts: overlappingShifts,
          }),
        },
      }),
      overlapRes
    );
    assert.equal(overlapRes.statusCode, 409);
    assert.equal(overlapRes.body?.code, 'SHIFT_CHANGE_CONFLICT');

    // 3. Valid non-overlapping edit (EVE 18:30-22:00) succeeds (200) even though expired SA_HIST_OLD references 'OLD_SHIFT'
    const validRes = createMockRes();
    const validShifts = [
      basePolicyPayload().shifts[0],
      { ...basePolicyPayload().shifts[1], startTime: '18:30' },
    ];
    await settingsHandler(
      createReq({
        url: '/api/admin/settings?op=attendance-policy',
        token: admA.idToken,
        query: { op: 'attendance-policy' },
        body: {
          action: 'publish',
          ...basePolicyPayload({
            effectiveFrom: '2026-12-20',
            shifts: validShifts,
          }),
        },
      }),
      validRes
    );
    assert.equal(validRes.statusCode, 200);

    // 4. Cross-tenant isolation: Comp B still has active EVE; delete EVE in Comp A after removing EMP_A1's EVE assignment -> Comp A succeeds (200)
    const delEveA = createMockRes();
    await employeesHandler(
      createReq({
        url: '/api/admin/employees?op=shift-assignments',
        token: admA.idToken,
        query: { op: 'shift-assignments' },
        body: { action: 'delete', employeeId: 'EMP_A1', assignmentId: 'SA_EMP_A1_EVE_2026-12-01' },
      }),
      delEveA
    );
    assert.equal(delEveA.statusCode, 200);

    const compADropEve = createMockRes();
    await settingsHandler(
      createReq({
        url: '/api/admin/settings?op=attendance-policy',
        token: admA.idToken,
        query: { op: 'attendance-policy' },
        body: {
          action: 'publish',
          ...basePolicyPayload({
            effectiveFrom: '2026-12-21',
            shifts: [basePolicyPayload().shifts[0]],
          }),
        },
      }),
      compADropEve
    );
    assert.equal(compADropEve.statusCode, 200);

    // 5. Concurrent publish / assignment race: Comp B adds a new DAY assignment while Comp A/B publishes, or Comp B drops EVE concurrently with new assignment
    const compC = `PRH1_RACE_${Date.now()}`;
    await db.doc(`companies/${compC}`).set({ name: 'PRH1 Race', status: 'Active' });
    const admC = await createToken(auth, `admc_${Date.now()}@test.local`, {
      role: 'admin',
      companyId: compC,
      employeeId: 'ADM_C',
    });
    await db.doc(`companies/${compC}/employees/ADM_C`).set({
      employeeId: 'ADM_C',
      fullName: 'Admin C',
      role: 'admin',
      status: 'Active',
      authUid: admC.uid,
    });
    await db.doc(`companies/${compC}/employees/EMP_C1`).set({
      employeeId: 'EMP_C1',
      fullName: 'Emp C1',
      role: 'employee',
      status: 'Active',
    });
    const pubC1 = createMockRes();
    await settingsHandler(
      createReq({
        url: '/api/admin/settings?op=attendance-policy',
        token: admC.idToken,
        query: { op: 'attendance-policy' },
        body: { action: 'publish', ...basePolicyPayload() },
      }),
      pubC1
    );
    assert.equal(pubC1.statusCode, 200);

    // Simulate race (Ordering A: publish first, assign second): publish policy dropping EVE concurrently with assigning EVE
    const rRacePub = createMockRes();
    const rRaceAssign = createMockRes();
    await Promise.all([
      settingsHandler(
        createReq({
          url: '/api/admin/settings?op=attendance-policy',
          token: admC.idToken,
          query: { op: 'attendance-policy' },
          body: {
            action: 'publish',
            ...basePolicyPayload({
              effectiveFrom: '2026-12-22',
              shifts: [basePolicyPayload().shifts[0]],
            }),
          },
        }),
        rRacePub
      ),
      employeesHandler(
        createReq({
          url: '/api/admin/employees?op=shift-assignments',
          token: admC.idToken,
          query: { op: 'shift-assignments' },
          body: { action: 'create', employeeId: 'EMP_C1', shiftId: 'EVE', effectiveFrom: '2026-12-22' },
        }),
        rRaceAssign
      ),
    ]);
    // Must NEVER allow both EVE assignment AND EVE removal to succeed together; exactly one wins (200) and one is rejected (409/400)
    assert.equal(rRacePub.statusCode === 200 && rRaceAssign.statusCode === 200, false);
    assert.ok(
      rRacePub.statusCode === 200 || rRaceAssign.statusCode === 200,
      `Expected one winner (200), got pub=${rRacePub.statusCode} assign=${rRaceAssign.statusCode}`
    );
    if (rRacePub.statusCode === 200) {
      assert.ok([400, 409].includes(rRaceAssign.statusCode), `Expected assign 400/409, got ${rRaceAssign.statusCode}`);
      const c1Assigns = await db.collection(`companies/${compC}/employees/EMP_C1/shift_assignments`).get();
      assert.equal(c1Assigns.size, 0, 'Rejected assignment must not leave an orphaned shift_assignment');
    } else {
      assert.equal(rRacePub.statusCode, 409);
      const c1Assigns = await db.collection(`companies/${compC}/employees/EMP_C1/shift_assignments`).get();
      assert.equal(c1Assigns.size, 1);
      const ptrSnap = await db.doc(`companies/${compC}/settings/attendance_policy`).get();
      const activeVerId = ptrSnap.data()?.activeVersionId;
      const activeVerSnap = await db.doc(`companies/${compC}/settings/attendance_policy/versions/${activeVerId}`).get();
      assert.ok(
        (activeVerSnap.data()?.shifts || []).some((s) => s.shiftId === 'EVE'),
        'Rejected publish must not overwrite active policy without EVE'
      );
    }

    // 6. D1 < D2 concurrent race (Ordering B: assign first, publish second):
    // assign EVE effective 2026-12-22 (open-ended) concurrently with publishing policy dropping EVE effective 2026-12-25
    const compD1D2 = `PRH1_D1D2_${Date.now()}`;
    await db.doc(`companies/${compD1D2}`).set({ name: 'PRH1 D1<D2', status: 'Active' });
    const admD = await createToken(auth, `admd_${Date.now()}@test.local`, {
      role: 'admin',
      companyId: compD1D2,
      employeeId: 'ADM_D',
    });
    await db.doc(`companies/${compD1D2}/employees/ADM_D`).set({
      employeeId: 'ADM_D',
      fullName: 'Admin D',
      role: 'admin',
      status: 'Active',
      authUid: admD.uid,
    });
    await db.doc(`companies/${compD1D2}/employees/EMP_D1`).set({
      employeeId: 'EMP_D1',
      fullName: 'Emp D1',
      role: 'employee',
      status: 'Active',
    });
    const pubD1 = createMockRes();
    await settingsHandler(
      createReq({
        url: '/api/admin/settings?op=attendance-policy',
        token: admD.idToken,
        query: { op: 'attendance-policy' },
        body: { action: 'publish', ...basePolicyPayload() },
      }),
      pubD1
    );
    assert.equal(pubD1.statusCode, 200);

    const rD1Assign = createMockRes();
    const rD2Pub = createMockRes();
    await Promise.all([
      employeesHandler(
        createReq({
          url: '/api/admin/employees?op=shift-assignments',
          token: admD.idToken,
          query: { op: 'shift-assignments' },
          body: { action: 'create', employeeId: 'EMP_D1', shiftId: 'EVE', effectiveFrom: '2026-12-22' },
        }),
        rD1Assign
      ),
      settingsHandler(
        createReq({
          url: '/api/admin/settings?op=attendance-policy',
          token: admD.idToken,
          query: { op: 'attendance-policy' },
          body: {
            action: 'publish',
            ...basePolicyPayload({
              effectiveFrom: '2026-12-25',
              shifts: [basePolicyPayload().shifts[0]],
            }),
          },
        }),
        rD2Pub
      ),
    ]);
    assert.equal(rD1Assign.statusCode === 200 && rD2Pub.statusCode === 200, false);
    assert.ok(
      rD1Assign.statusCode === 200 || rD2Pub.statusCode === 200,
      `Expected one winner (200), got assign=${rD1Assign.statusCode} pub=${rD2Pub.statusCode}`
    );
    if (rD2Pub.statusCode === 200) {
      assert.ok([400, 409].includes(rD1Assign.statusCode), `Expected assign 400/409, got ${rD1Assign.statusCode}`);
      const d1Assigns = await db.collection(`companies/${compD1D2}/employees/EMP_D1/shift_assignments`).get();
      assert.equal(d1Assigns.size, 0, 'Rejected open-ended assignment must not exist when 2026-12-25 policy dropped EVE');
    } else {
      assert.equal(rD2Pub.statusCode, 409);
      const d1Assigns = await db.collection(`companies/${compD1D2}/employees/EMP_D1/shift_assignments`).get();
      assert.equal(d1Assigns.size, 1);
      const versionsSnap = await db
        .collection(`companies/${compD1D2}/settings/attendance_policy/versions`)
        .where('effectiveFrom', '==', '2026-12-25')
        .get();
      assert.equal(versionsSnap.size, 0, 'Rejected 2026-12-25 publish must not persist a conflicting policy version');
    }

    // 7. >50 applicable future policy versions triggers explicit 409 TOO_MANY_FUTURE_POLICY_VERSIONS (never silently truncates)
    const compOverflow = `PRH1_FV50_${Date.now()}`;
    await db.doc(`companies/${compOverflow}`).set({ name: 'PRH1 FV50', status: 'Active' });
    const admO = await createToken(auth, `admo_${Date.now()}@test.local`, {
      role: 'admin',
      companyId: compOverflow,
      employeeId: 'ADM_O',
    });
    await db.doc(`companies/${compOverflow}/employees/ADM_O`).set({
      employeeId: 'ADM_O',
      fullName: 'Admin O',
      role: 'admin',
      status: 'Active',
      authUid: admO.uid,
    });
    await db.doc(`companies/${compOverflow}/employees/EMP_O1`).set({
      employeeId: 'EMP_O1',
      fullName: 'Emp O1',
      role: 'employee',
      status: 'Active',
    });
    const pubO = createMockRes();
    await settingsHandler(
      createReq({
        url: '/api/admin/settings?op=attendance-policy',
        token: admO.idToken,
        query: { op: 'attendance-policy' },
        body: { action: 'publish', ...basePolicyPayload() },
      }),
      pubO
    );
    assert.equal(pubO.statusCode, 200);

    const fvBatch = db.batch();
    const baseVerData = basePolicyPayload();
    for (let i = 1; i <= 51; i++) {
      const month = i <= 31 ? '01' : '02';
      const day = String(i <= 31 ? i : i - 31).padStart(2, '0');
      const eff = `2027-${month}-${day}`;
      fvBatch.set(db.doc(`companies/${compOverflow}/settings/attendance_policy/versions/fv_${i}`), {
        version: i + 1,
        ...baseVerData,
        effectiveFrom: eff,
        status: 'scheduled',
      });
    }
    await fvBatch.commit();

    const rOverflow = createMockRes();
    await employeesHandler(
      createReq({
        url: '/api/admin/employees?op=shift-assignments',
        token: admO.idToken,
        query: { op: 'shift-assignments' },
        body: { action: 'create', employeeId: 'EMP_O1', shiftId: 'EVE', effectiveFrom: '2026-12-22' },
      }),
      rOverflow
    );
    assert.equal(rOverflow.statusCode, 409);
    assert.equal(rOverflow.body?.code, 'TOO_MANY_FUTURE_POLICY_VERSIONS');

    // Narrowing effectiveTo before the 51 future versions succeeds cleanly
    const rNarrow = createMockRes();
    await employeesHandler(
      createReq({
        url: '/api/admin/employees?op=shift-assignments',
        token: admO.idToken,
        query: { op: 'shift-assignments' },
        body: {
          action: 'create',
          employeeId: 'EMP_O1',
          shiftId: 'EVE',
          effectiveFrom: '2026-12-22',
          effectiveTo: '2026-12-31',
        },
      }),
      rNarrow
    );
    assert.equal(rNarrow.statusCode, 200);

    await db.recursiveDelete(db.doc(`companies/${compA}`)).catch(() => {});
    await db.recursiveDelete(db.doc(`companies/${compB}`)).catch(() => {});
    await db.recursiveDelete(db.doc(`companies/${compC}`)).catch(() => {});
    await db.recursiveDelete(db.doc(`companies/${compD1D2}`)).catch(() => {});
    await db.recursiveDelete(db.doc(`companies/${compOverflow}`)).catch(() => {});
  }
);

test(
  'PRH-1 (Emulator): Bounded pagination (>500 active shift assignments) detects removed shift on page 2',
  { skip: !EMULATOR_READY },
  async () => {
    const db = getAdminDb();
    const companyId = `PRH1_SCALE_${Date.now()}`;
    await db.doc(`companies/${companyId}`).set({ name: 'PRH1 Scale Co', status: 'Active' });

    // Seed 520 active shift assignments (519 on DAY, 1 on EVE at index 519 -> page 2)
    let batch = db.batch();
    let count = 0;
    for (let i = 0; i < 520; i += 1) {
      const empId = `EMP_${String(i).padStart(4, '0')}`;
      const shiftId = i === 519 ? 'EVE' : 'DAY';
      const ref = db.doc(`companies/${companyId}/employees/${empId}/shift_assignments/SA_${i}`);
      batch.set(ref, {
        assignmentId: `SA_${i}`,
        companyId,
        employeeId: empId,
        shiftId,
        effectiveFrom: '2026-12-01',
        effectiveTo: null,
        effectiveToSortKey: '9999-12-31',
        slotOrder: 1,
      });
      count += 1;
      if (count % 400 === 0) {
        await batch.commit();
        batch = db.batch();
      }
    }
    if (count % 400 !== 0) {
      await batch.commit();
    }

    const validated = validateAttendancePolicyInput(
      basePolicyPayload({
        effectiveFrom: '2026-12-25',
        shifts: [basePolicyPayload().shifts[0]],
      }),
      { companyTodayStr: '2027-01-01' }
    );

    await assert.rejects(
      () =>
        publishAttendancePolicyVersion(db, {
          companyId,
          actorEmployeeId: 'ADM',
          actorRole: 'admin',
          input: validated,
        }),
      (err) => err?.statusCode === 409 && err?.code === 'SHIFT_IN_USE_BY_ACTIVE_ASSIGNMENTS'
    );

    await db.recursiveDelete(db.doc(`companies/${companyId}`)).catch(() => {});
  }
);
