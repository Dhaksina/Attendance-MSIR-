import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const {
  hydratePolicyDraftFromVersionOrLegacy,
  buildPublishPayloadFromDraft,
  classifyPolicyVersionStatus,
  createDefaultShiftDefinition,
} = jiti('../src/utils/attendancePolicyV2.ts');
const settingsHandler = jiti('../api/admin/settings.ts').default;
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

function createReq({ method = 'POST', token = null, query = {}, body = {} }) {
  return {
    method,
    url: '/api/admin/settings?op=attendance-policy',
    headers: token ? { authorization: `Bearer ${token}` } : {},
    query,
    body,
  };
}

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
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
    setHeader() {},
  };
}

test('Phase D.3.1 Unit: Legacy hydration, payload building, and version status classification', () => {
  // 1. Legacy hydration preserves existing settings
  const legacy = {
    shiftStart: '08:30',
    shiftEnd: '17:00',
    gracePeriodMinutes: 15,
    absenceProcessingDelayMinutes: 45,
    attendanceGoLiveDate: '2026-06-01',
    attendanceCycleStartDay: 26,
    timezone: 'Asia/Dubai',
    geofenceRadiusMeters: 400,
    officeLatitude: 13.0827,
    officeLongitude: 80.2707,
    officeAddress: 'Chennai HQ',
    maxGpsAccuracyMeters: 120,
    enforceOfficeGeofence: true,
    allowRestrictedFieldWork: false,
    autoCheckout: false,
    weeklyOffDays: [5, 6],
    holidays: [{ date: '2026-12-02', name: 'National Day', type: 'National' }],
  };
  const draft = hydratePolicyDraftFromVersionOrLegacy(null, legacy);
  assert.equal(draft.timezone, 'Asia/Dubai');
  assert.equal(draft.attendanceCycleStartDay, 26);
  assert.equal(draft.attendanceGoLiveDate, '2026-06-01');
  assert.equal(draft.autoCheckout, false);
  assert.equal(draft.geofencePolicy.geofenceRadiusMeters, 400);
  assert.equal(draft.geofencePolicy.officeLatitude, 13.0827);
  assert.equal(draft.geofencePolicy.officeLongitude, 80.2707);
  assert.equal(draft.geofencePolicy.officeAddress, 'Chennai HQ');
  assert.equal(draft.geofencePolicy.maxGpsAccuracyMeters, 120);
  assert.equal(draft.geofencePolicy.enforceOfficeGeofence, true);
  assert.equal(draft.geofencePolicy.allowRestrictedFieldWork, false);
  assert.deepEqual(draft.weeklyOffDays, [5, 6]);
  assert.equal(draft.holidays.length, 1);
  assert.equal(draft.shifts.length, 1);
  assert.equal(draft.shifts[0].startTime, '08:30');
  assert.equal(draft.shifts[0].endTime, '17:00');
  assert.equal(draft.shifts[0].gracePeriodMinutes, 15);

  const initialPayload = buildPublishPayloadFromDraft({ ...draft, changeReason: 'Initial publish' }, null);
  assert.equal(initialPayload.expectedActiveVersionId, null);

  // 2. Payload builder preserves expectedActiveVersionId & multi-shift config
  draft.allowMultipleShiftsPerDay = true;
  draft.maxShiftsPerEmployeePerDay = 2;
  draft.changeReason = 'Enable dual shifts';
  draft.shifts.push(
    createDefaultShiftDefinition({
      shiftId: 'SHIFT_NIGHT',
      code: 'NIGHT',
      name: 'Night Shift',
      startTime: '22:00',
      endTime: '06:00',
      isOvernight: true,
    })
  );
  const payload = buildPublishPayloadFromDraft(draft, 'APV_2026-12-01_001');
  assert.equal(payload.expectedActiveVersionId, 'APV_2026-12-01_001');
  assert.equal(payload.allowMultipleShiftsPerDay, true);
  assert.equal(payload.maxShiftsPerEmployeePerDay, 2);
  assert.equal(payload.shifts.length, 2);
  assert.equal(payload.shifts[1].isOvernight, true);

  // 3. Version classification (Effective / Scheduled / Historical)
  assert.equal(
    classifyPolicyVersionStatus(
      { versionId: 'APV_2026-12-01_001', effectiveFrom: '2026-12-01' },
      'APV_2026-12-01_001',
      '2026-12-29'
    ),
    'Effective'
  );
  assert.equal(
    classifyPolicyVersionStatus(
      { versionId: 'APV_2027-01-01_001', effectiveFrom: '2027-01-01' },
      'APV_2026-12-01_001',
      '2026-12-29'
    ),
    'Scheduled'
  );
  assert.equal(
    classifyPolicyVersionStatus(
      { versionId: 'APV_2026-11-01_001', effectiveFrom: '2026-11-01' },
      'APV_2026-12-01_001',
      '2026-12-29'
    ),
    'Historical'
  );
});

test(
  'Phase D.3.1 Emulator: v2.1 policy GET/publish, validation, 409 conflict, scheduled future version, RBAC & tenant isolation',
  { skip: !EMULATOR_READY },
  async () => {
    const auth = getAdminAuth();
    const db = getAdminDb();
    const cid = `COMP_D31_${Date.now()}`;
    const otherCid = `COMP_D31_OTHER_${Date.now()}`;

    await Promise.all([
      db.doc(`companies/${cid}`).set({ companyId: cid, name: 'D3.1 Corp', status: 'Active' }),
      db.doc(`companies/${otherCid}`).set({ companyId: otherCid, name: 'Other Corp', status: 'Active' }),
    ]);

    const [adm, mgr, emp, superAdm, otherAdm] = await Promise.all([
      createToken(auth, `adm.${cid}@test.local`, { companyId: cid, employeeId: 'ADM_D31', role: 'admin', authVersion: 1 }),
      createToken(auth, `mgr.${cid}@test.local`, { companyId: cid, employeeId: 'MGR_D31', role: 'manager', authVersion: 1 }),
      createToken(auth, `emp.${cid}@test.local`, { companyId: cid, employeeId: 'EMP_D31', role: 'employee', authVersion: 1 }),
      createToken(auth, `sa.${cid}@test.local`, { role: 'super_admin', authVersion: 1 }),
      createToken(auth, `adm.${otherCid}@test.local`, { companyId: otherCid, employeeId: 'ADM_OTHER', role: 'admin', authVersion: 1 }),
    ]);

    await Promise.all([
      db.doc(`companies/${cid}/employees/ADM_D31`).set({ employeeId: 'ADM_D31', companyId: cid, authUid: adm.uid, role: 'admin', status: 'Active', authVersion: 1 }),
      db.doc(`companies/${cid}/employees/MGR_D31`).set({ employeeId: 'MGR_D31', companyId: cid, authUid: mgr.uid, role: 'manager', status: 'Active', authVersion: 1 }),
      db.doc(`companies/${cid}/employees/EMP_D31`).set({ employeeId: 'EMP_D31', companyId: cid, authUid: emp.uid, role: 'employee', status: 'Active', authVersion: 1 }),
      db.doc(`companies/${otherCid}/employees/ADM_OTHER`).set({ employeeId: 'ADM_OTHER', companyId: otherCid, authUid: otherAdm.uid, role: 'admin', status: 'Active', authVersion: 1 }),
    ]);

    // 1. RBAC & tenant isolation
    for (const tok of [mgr.idToken, emp.idToken, superAdm.idToken]) {
      const rGet = createMockRes();
      await settingsHandler(createReq({ method: 'GET', token: tok, query: { op: 'attendance-policy' } }), rGet);
      assert.equal(rGet.statusCode, 403);
      const rPost = createMockRes();
      await settingsHandler(createReq({ method: 'POST', token: tok, query: { op: 'attendance-policy' }, body: {} }), rPost);
      assert.equal(rPost.statusCode, 403);
    }
    const crossGet = createMockRes();
    await settingsHandler(createReq({ method: 'GET', token: otherAdm.idToken, query: { op: 'attendance-policy', companyId: cid } }), crossGet);
    assert.equal(crossGet.statusCode, 403);

    // 2. Initial GET returns empty versions
    const initGet = createMockRes();
    await settingsHandler(createReq({ method: 'GET', token: adm.idToken, query: { op: 'attendance-policy' } }), initGet);
    assert.equal(initGet.statusCode, 200);
    assert.deepEqual(initGet.body.versions, []);

    // 3. Validation rejects short changeReason (<5 chars)
    const draft1 = hydratePolicyDraftFromVersionOrLegacy(null, { timezone: 'Asia/Kolkata' });
    draft1.changeReason = 'abc';
    const badReasonRes = createMockRes();
    await settingsHandler(
      createReq({ method: 'POST', token: adm.idToken, query: { op: 'attendance-policy' }, body: buildPublishPayloadFromDraft(draft1, null) }),
      badReasonRes
    );
    assert.equal(badReasonRes.statusCode, 400);

    // 4. Concurrent initial publish race with expectedActiveVersionId: null -> one 200, one 409
    draft1.changeReason = 'Initial v2.1 multi-shift publish';
    draft1.effectiveFrom = '2026-12-01';
    draft1.confirmRetroactive = true;
    draft1.allowMultipleShiftsPerDay = true;
    draft1.maxShiftsPerEmployeePerDay = 2;
    draft1.shifts[0].breakPolicy = {
      mode: 'punch_tracked',
      unpaidBreakMinutes: 30,
      minShiftMinutesForBreak: 240,
      maxBreaksPerShift: 2,
      requireLocationOnBreak: true,
    };
    draft1.shifts[0].overtimePolicy = {
      enabled: true,
      minOvertimeMinutes: 30,
      roundingMinutes: 15,
      maxDailyOvertimeMinutes: 180,
      requiresApproval: true,
    };
    draft1.shifts.push(
      createDefaultShiftDefinition({
        shiftId: 'SHIFT_NIGHT',
        code: 'NIGHT',
        name: 'Night Shift',
        startTime: '22:00',
        endTime: '06:00',
        isOvernight: true,
      })
    );

    const raceResA = createMockRes();
    const raceResB = createMockRes();
    await Promise.all([
      settingsHandler(
        createReq({ method: 'POST', token: adm.idToken, query: { op: 'attendance-policy' }, body: buildPublishPayloadFromDraft(draft1, null) }),
        raceResA
      ),
      settingsHandler(
        createReq({ method: 'POST', token: adm.idToken, query: { op: 'attendance-policy' }, body: buildPublishPayloadFromDraft(draft1, null) }),
        raceResB
      ),
    ]);
    const winner = raceResA.statusCode === 200 ? raceResA : raceResB;
    const loser = raceResA.statusCode === 200 ? raceResB : raceResA;
    assert.equal(winner.statusCode, 200, JSON.stringify(winner.body));
    assert.equal(loser.statusCode, 409, JSON.stringify(loser.body));
    assert.equal(loser.body.code, 'POLICY_VERSION_CONFLICT');
    const pub1 = winner;
    const v1Id = pub1.body.version.versionId;
    assert.match(v1Id, /^APV_2026-12-01_/);

    // 5. Publish scheduled future version (effectiveFrom = 2099-01-01)
    const draft2 = hydratePolicyDraftFromVersionOrLegacy(pub1.body.version, {});
    draft2.effectiveFrom = '2099-01-01';
    draft2.changeReason = 'Scheduled future shift update';
    const pub2 = createMockRes();
    await settingsHandler(
      createReq({ method: 'POST', token: adm.idToken, query: { op: 'attendance-policy' }, body: buildPublishPayloadFromDraft(draft2, v1Id) }),
      pub2
    );
    assert.equal(pub2.statusCode, 200, JSON.stringify(pub2.body));
    const v2Id = pub2.body.version.versionId;

    // 6. Verify GET shows effectiveVersion = v1Id and scheduledFutureVersions includes v2Id
    const getAfter = createMockRes();
    await settingsHandler(createReq({ method: 'GET', token: adm.idToken, query: { op: 'attendance-policy' } }), getAfter);
    assert.equal(getAfter.statusCode, 200);
    assert.equal(getAfter.body.effectiveVersion.versionId, v1Id);
    assert.equal(getAfter.body.scheduledFutureVersions.length, 1);
    assert.equal(getAfter.body.scheduledFutureVersions[0].versionId, v2Id);
    assert.equal(getAfter.body.versions.length, 2);

    // 7. Optimistic concurrency conflict (409 POLICY_VERSION_CONFLICT) with stale expectedActiveVersionId
    const draft3 = hydratePolicyDraftFromVersionOrLegacy(pub2.body.version, {});
    draft3.effectiveFrom = '2099-02-01';
    draft3.changeReason = 'Stale concurrent edit';
    const conflictRes = createMockRes();
    await settingsHandler(
      createReq({ method: 'POST', token: adm.idToken, query: { op: 'attendance-policy' }, body: buildPublishPayloadFromDraft(draft3, v1Id) }),
      conflictRes
    );
    assert.equal(conflictRes.statusCode, 409);
    assert.equal(conflictRes.body.code, 'POLICY_VERSION_CONFLICT');
  }
);

test('Phase D.3.1 Remediation Regression: UI wiring guards for SettingsPage & AttendancePolicyV2Editor', () => {
  const settingsSrc = fs.readFileSync(new URL('../src/pages/SettingsPage.tsx', import.meta.url), 'utf8');
  assert.ok(!settingsSrc.includes('getAttendancePolicyApi().catch(() => null)'), 'Must not swallow getAttendancePolicyApi errors');
  assert.ok(!settingsSrc.includes("activeTab === 'attendance' || role === 'admin'"), 'handleSave must only publish attendance policy on attendance tab');
  assert.ok(!settingsSrc.includes('Automatic Shift Completion'), 'Duplicate autoCheckout control must be removed');

  const editorSrc = fs.readFileSync(new URL('../src/components/settings/AttendancePolicyV2Editor.tsx', import.meta.url), 'utf8');
  assert.ok(editorSrc.includes('createPortal('), 'Snapshot modal must render via createPortal');
  assert.ok(editorSrc.includes('key={`shift_card_${idx}`}'), 'Shift card key must not include shift.shiftId');
  assert.ok(editorSrc.includes('grid-cols-1 sm:grid-cols-3 gap-2'), 'Overtime Policy grid must stack cleanly on mobile');
});
