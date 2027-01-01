import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const punchHandler = jiti('../api/attendance/punch.ts').default;
const approvalsHandler = jiti('../api/approvals/action.ts').default;
const settingsHandler = jiti('../api/admin/settings.ts').default;
const shiftAssignHandler = jiti('../api/admin/employees.ts').default;
const { processCompanyAbsences, runCronAbsenceProcessing } = jiti('../api/attendance/_absenceProcessor.ts');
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
  const res = {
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
  return res;
}

test('Phase D.1 Unit: firestore.indexes.json includes overtime_requests composite index and cron budget respects 10s wall-time', () => {
  const indexes = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'firestore.indexes.json'), 'utf8'));
  const otIdx = (indexes.indexes || []).find(
    (idx) =>
      idx.collectionGroup === 'overtime_requests' &&
      Array.isArray(idx.fields) &&
      idx.fields[0]?.fieldPath === 'employeeId' &&
      idx.fields[1]?.fieldPath === 'date'
  );
  assert.ok(otIdx, 'overtime_requests (employeeId, date) composite index must be present');

  const absenceSrc = fs.readFileSync(path.join(process.cwd(), 'api/attendance/_absenceProcessor.ts'), 'utf8');
  assert.match(absenceSrc, /safeDefaultCronBudgetMs/);
  assert.match(absenceSrc, /VERCEL_FUNCTION_MAX_DURATION_MS/);
});

test(
  'Phase D.1 Emulator: Overnight reg + OT, auto-approved OT guard, server-derived breaks, multi-shift rollup & ambiguous shift rejection, policy goLiveDate, RBAC',
  { skip: !EMULATOR_READY && 'Requires isolated Firebase Emulator (firebase.ci.json)' },
  async () => {
    const auth = getAdminAuth();
    const db = getAdminDb();
    const coId = 'CO_PHASE_D1';
    const otherCoId = 'CO_PHASE_D1_OTHER';
    const ts = Date.now();

    const [adm, mgr, emp, empMulti, otherAdm] = await Promise.all([
      createToken(auth, `adm_d1_${ts}@d1.local`, { companyId: coId, employeeId: 'ADM_D1', role: 'admin' }),
      createToken(auth, `mgr_d1_${ts}@d1.local`, { companyId: coId, employeeId: 'MGR_D1', role: 'manager' }),
      createToken(auth, `emp_d1_${ts}@d1.local`, { companyId: coId, employeeId: 'EMP_D1', role: 'employee' }),
      createToken(auth, `empm_d1_${ts}@d1.local`, { companyId: coId, employeeId: 'EMP_MD1', role: 'employee' }),
      createToken(auth, `oadm_d1_${ts}@d1.local`, { companyId: otherCoId, employeeId: 'OADM_D1', role: 'admin' }),
    ]);
    const admToken = adm.idToken;
    const mgrToken = mgr.idToken;
    const empToken = emp.idToken;
    const empMultiToken = empMulti.idToken;
    const otherAdmToken = otherAdm.idToken;

    const todayRes = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const dObj = new Date(`${todayRes}T12:00:00Z`);
    const pastDate = '2026-12-23'; // Wednesday (non-weekly-off)
    const pastDate2 = '2026-12-24'; // Thursday (non-weekly-off)

    await Promise.all([
      db.doc(`companies/${coId}`).set({ companyId: coId, companyName: 'Phase D1 Co', status: 'Active' }),
      db.doc(`companies/${otherCoId}`).set({ companyId: otherCoId, companyName: 'Other D1 Co', status: 'Active' }),
      db.doc(`companies/${coId}/settings/attendance`).set({
        timezone: 'Asia/Kolkata',
        weeklyOffDays: [0],
        holidays: [],
        officeAddress: 'Main Office',
        officeLocation: { latitude: 13.0827, longitude: 80.2707 },
        geofenceRadius: 2000,
      }),
      db.doc(`companies/${coId}/employees/ADM_D1`).set({ employeeId: 'ADM_D1', companyId: coId, fullName: 'Admin D1', role: 'admin', status: 'Active', joiningDate: '2025-01-01', authUid: adm.uid }),
      db.doc(`companies/${coId}/employees/MGR_D1`).set({ employeeId: 'MGR_D1', companyId: coId, fullName: 'Manager D1', role: 'manager', status: 'Active', joiningDate: '2025-01-01', authUid: mgr.uid }),
      db.doc(`companies/${coId}/employees/EMP_D1`).set({ employeeId: 'EMP_D1', companyId: coId, fullName: 'Emp D1', role: 'employee', status: 'Active', joiningDate: '2025-01-01', managerEmployeeId: 'MGR_D1', authUid: emp.uid }),
      db.doc(`companies/${coId}/employees/EMP_MD1`).set({ employeeId: 'EMP_MD1', companyId: coId, fullName: 'Emp Multi D1', role: 'employee', status: 'Active', joiningDate: '2025-01-01', managerEmployeeId: 'MGR_D1', authUid: empMulti.uid }),
      db.doc(`companies/${otherCoId}/employees/OADM_D1`).set({ employeeId: 'OADM_D1', companyId: otherCoId, fullName: 'Other Admin', role: 'admin', status: 'Active', authUid: otherAdm.uid }),
    ]);

    // Publish v2.1 policy with NIGHT (overnight + punch_tracked break + requiresApproval OT), AUTO_OT (requiresApproval: false), and DAY2
    const polRes = createMockRes();
    await settingsHandler(
      createReq({
        url: '/api/admin/settings?op=attendance-policy',
        query: { op: 'attendance-policy' },
        token: admToken,
        body: {
          effectiveFrom: '2026-01-01',
          changeReason: 'Phase D1 test policy setup',
          attendanceGoLiveDate: '2026-01-01',
          timezone: 'Asia/Kolkata',
          weeklyOffDays: [0],
          holidays: [],
          geofencePolicy: {
            enforceOfficeGeofence: true,
            officeLatitude: 13.0827,
            officeLongitude: 80.2707,
            officeRadiusMeters: 2000,
            officeAddress: 'Main Office',
            allowedLocationModes: ['Office', 'Work From Home', 'Client On-Site', 'Field Work'],
          },
          allowMultipleShiftsPerDay: true,
          maxShiftsPerEmployeePerDay: 3,
          defaultShiftId: 'NIGHT',
          shifts: [
            {
              shiftId: 'NIGHT',
              code: 'NIGHT',
              name: 'Night Shift',
              startTime: '22:00',
              endTime: '06:00',
              isOvernight: true,
              maxShiftDurationMinutes: 840,
              gracePeriodMinutes: 15,
              breakPolicy: { mode: 'punch_tracked', unpaidBreakMinutes: 30, minShiftMinutesForBreak: 240, maxBreaksPerShift: 2, requireLocationOnBreak: false },
              overtimePolicy: { enabled: true, minOvertimeMinutes: 30, roundingMinutes: 15, maxDailyOvertimeMinutes: 240, requiresApproval: true },
            },
            {
              shiftId: 'AUTO_OT',
              code: 'AUTO_OT',
              name: 'Auto OT Shift',
              startTime: '09:00',
              endTime: '17:00',
              isOvernight: false,
              maxShiftDurationMinutes: 720,
              gracePeriodMinutes: 15,
              breakPolicy: { mode: 'none', unpaidBreakMinutes: 0, minShiftMinutesForBreak: 0, maxBreaksPerShift: null, requireLocationOnBreak: false },
              overtimePolicy: { enabled: true, minOvertimeMinutes: 30, roundingMinutes: 15, maxDailyOvertimeMinutes: 240, requiresApproval: false },
            },
            {
              shiftId: 'DAY2',
              code: 'DAY2',
              name: 'Evening Shift',
              startTime: '18:00',
              endTime: '21:00',
              isOvernight: false,
              maxShiftDurationMinutes: 480,
              gracePeriodMinutes: 15,
              breakPolicy: { mode: 'none', unpaidBreakMinutes: 0, minShiftMinutesForBreak: 0, maxBreaksPerShift: null, requireLocationOnBreak: false },
              overtimePolicy: { enabled: false, minOvertimeMinutes: 0, roundingMinutes: 15, maxDailyOvertimeMinutes: 0, requiresApproval: true },
            },
          ],
          confirmRetroactive: true,
        },
      }),
      polRes
    );
    assert.equal(polRes.statusCode, 200, JSON.stringify(polRes.body));

    // =========================================================================
    // 1. Overnight Regularization Submission & Approval (recomputes OT)
    // =========================================================================
    const regSub = createMockRes();
    await approvalsHandler(
      createReq({
        url: '/api/approvals/action',
        token: empToken,
        body: {
          action: 'submit_regularization',
          date: pastDate,
          punchType: 'Both (Full Day)',
          requestedCheckIn: '10:00 PM',
          requestedCheckOut: '07:30 AM', // 570m worked (480m shift -> 90m OT)
          category: 'Forgot Check-In / Check-Out',
          reason: 'Overnight shift punch missed',
        },
      }),
      regSub
    );
    assert.equal(regSub.statusCode, 200, JSON.stringify(regSub.body));
    const regId = regSub.body.request.id;

    // Self-approval blocked (403) & cross-tenant blocked (403)
    const selfReg = createMockRes();
    await approvalsHandler(
      createReq({ url: '/api/approvals/action', token: empToken, body: { entity: 'regularization', requestId: regId, decision: 'Approved' } }),
      selfReg
    );
    assert.equal(selfReg.statusCode, 403);

    const crossReg = createMockRes();
    await approvalsHandler(
      createReq({ url: '/api/approvals/action', token: otherAdmToken, body: { entity: 'regularization', requestId: regId, decision: 'Approved' } }),
      crossReg
    );
    assert.ok(crossReg.statusCode === 403 || crossReg.statusCode === 404);

    // Manager approves overnight regularization -> attDoc updated with 570m & 90m Pending OT
    const regApp = createMockRes();
    await approvalsHandler(
      createReq({ url: '/api/approvals/action', token: mgrToken, body: { entity: 'regularization', requestId: regId, decision: 'Approved', remarks: 'Verified overnight' } }),
      regApp
    );
    assert.equal(regApp.statusCode, 200, JSON.stringify(regApp.body));
    const attAfterReg = (await db.doc(`companies/${coId}/attendance/${regSub.body.request.attendanceDocId}`).get()).data();
    assert.equal(attAfterReg.workingMinutes, 570);
    assert.equal(attAfterReg.isOvernight, true);
    assert.equal(attAfterReg.overtimeMinutes, 90);
    assert.equal(attAfterReg.overtimeStatus, 'Pending');

    // =========================================================================
    // 2. Auto-Approved Overtime Duplicate Guard (requiresApproval: false)
    // =========================================================================
    await db.doc(`companies/${coId}/employees/EMP_D1/shift_assignments/ASN_AUTO`).set({
      assignmentId: 'ASN_AUTO', companyId: coId, employeeId: 'EMP_D1', shiftId: 'AUTO_OT',
      effectiveFrom: pastDate2, effectiveTo: pastDate2, effectiveToSortKey: pastDate2, slotOrder: 1,
    });
    await db.doc(`companies/${coId}/attendance/EMP_D1_${pastDate2}`).set({
      id: `EMP_D1_${pastDate2}`, companyId: coId, employeeId: 'EMP_D1', date: pastDate2,
      shiftId: 'AUTO_OT', checkIn: '09:00 AM', checkOut: '07:00 PM', workingMinutes: 600,
      netWorkedMinutes: 600, status: 'Present', overtimeMinutes: 120, overtimeStatus: 'Approved', approvedOvertimeMinutes: 120,
    });
    const dupOtRes = createMockRes();
    await approvalsHandler(
      createReq({
        url: '/api/approvals/action',
        token: empToken,
        body: { action: 'submit_overtime', date: pastDate2, shiftId: 'AUTO_OT', reason: 'Attempt duplicate' },
      }),
      dupOtRes
    );
    assert.equal(dupOtRes.statusCode, 409, JSON.stringify(dupOtRes.body));
    assert.equal(dupOtRes.body.code, 'OVERTIME_ALREADY_APPROVED');

    // Non-overnight regularization with out <= in must still be rejected (400)
    const badDayReg = createMockRes();
    await approvalsHandler(
      createReq({
        url: '/api/approvals/action',
        token: empToken,
        body: {
          action: 'submit_regularization',
          date: pastDate2,
          shiftId: 'AUTO_OT',
          punchType: 'Both (Full Day)',
          requestedCheckIn: '06:00 PM',
          requestedCheckOut: '09:00 AM',
          category: 'Forgot Check-In / Check-Out',
          reason: 'Should fail on day shift',
        },
      }),
      badDayReg
    );
    assert.equal(badDayReg.statusCode, 400);

    // =========================================================================
    // 3. Multi-Shift Ambiguous Punch Selection + Server-Derived Breaks + Check-In Rollup
    // =========================================================================
    for (const [sid, slot] of [['AUTO_OT', 1], ['DAY2', 2]]) {
      const aRes = createMockRes();
      await shiftAssignHandler(
        createReq({
          url: '/api/admin/employees?op=shift-assignments',
          query: { op: 'shift-assignments' },
          token: admToken,
          body: { action: 'create', employeeId: 'EMP_MD1', shiftId: sid, effectiveFrom: todayRes, slotOrder: slot },
        }),
        aRes
      );
      assert.equal(aRes.statusCode, 200, JSON.stringify(aRes.body));
    }

    // Check-in without shiftId on multi-shift day -> 400 AMBIGUOUS_SHIFT_SELECTION
    const ambIn = createMockRes();
    await punchHandler(
      createReq({ url: '/api/attendance/punch', token: empMultiToken, body: { action: 'check-in', location: { latitude: 13.0827, longitude: 80.2707, accuracy: 20, locationType: 'Office' } } }),
      ambIn
    );
    assert.equal(ambIn.statusCode, 400);
    assert.equal(ambIn.body.code, 'AMBIGUOUS_SHIFT_SELECTION');

    // submit_regularization without shiftId on multi-shift day -> 400 AMBIGUOUS_SHIFT_SELECTION
    const ambReg = createMockRes();
    await approvalsHandler(
      createReq({
        url: '/api/approvals/action',
        token: empMultiToken,
        body: {
          action: 'submit_regularization',
          date: todayRes,
          punchType: 'Both (Full Day)',
          requestedCheckIn: '09:00 AM',
          requestedCheckOut: '05:00 PM',
          category: 'Forgot Check-In / Check-Out',
          reason: 'Ambiguous shift reg',
        },
      }),
      ambReg
    );
    assert.equal(ambReg.statusCode, 400);
    assert.equal(ambReg.body.code, 'AMBIGUOUS_SHIFT_SELECTION');

    // Check-in Shift 1 -> rollup created IMMEDIATELY as Incomplete (HIGH-2)
    const in1 = createMockRes();
    await punchHandler(
      createReq({ url: '/api/attendance/punch', token: empMultiToken, body: { action: 'check-in', shiftId: 'AUTO_OT', location: { latitude: 13.0827, longitude: 80.2707, accuracy: 20, locationType: 'Office' } } }),
      in1
    );
    assert.equal(in1.statusCode, 200, JSON.stringify(in1.body));
    const rollupAfterIn1 = (await db.doc(`companies/${coId}/attendance/EMP_MD1_${todayRes}`).get()).data();
    assert.ok(rollupAfterIn1, 'rollup must be created on first shift check-in');
    assert.equal(rollupAfterIn1.recordKind, 'multi_shift_rollup');
    assert.equal(rollupAfterIn1.status, 'Incomplete');
    assert.equal(rollupAfterIn1.isIncomplete, true);

    // Check-in Shift 2 -> rollup updated with both sourceShiftDocIds
    const in2 = createMockRes();
    await punchHandler(
      createReq({ url: '/api/attendance/punch', token: empMultiToken, body: { action: 'check-in', shiftId: 'DAY2', location: { latitude: 13.0827, longitude: 80.2707, accuracy: 20, locationType: 'Office' } } }),
      in2
    );
    assert.equal(in2.statusCode, 200, JSON.stringify(in2.body));
    const rollupOnCheckIn = (await db.doc(`companies/${coId}/attendance/EMP_MD1_${todayRes}`).get()).data();
    assert.equal(rollupOnCheckIn.recordKind, 'multi_shift_rollup');
    assert.equal(rollupOnCheckIn.sourceShiftDocIds.length, 2);

    // HIGH-3: submit_overtime without shiftId on multi-shift day must NOT target multi_shift_rollup -> 400 AMBIGUOUS_SHIFT_SELECTION
    const ambOt = createMockRes();
    await approvalsHandler(
      createReq({ url: '/api/approvals/action', token: empMultiToken, body: { action: 'submit_overtime', date: todayRes, reason: 'Attempt rollup OT' } }),
      ambOt
    );
    assert.equal(ambOt.statusCode, 400);
    assert.equal(ambOt.body.code, 'AMBIGUOUS_SHIFT_SELECTION');

    // Ambiguous check-out without shiftId when 2 shifts are open -> 400 AMBIGUOUS_SHIFT_SELECTION
    const ambOut = createMockRes();
    await punchHandler(
      createReq({ url: '/api/attendance/punch', token: empMultiToken, body: { action: 'check-out', location: { latitude: 13.0827, longitude: 80.2707, accuracy: 20, locationType: 'Office' } } }),
      ambOut
    );
    assert.equal(ambOut.statusCode, 400);
    assert.equal(ambOut.body.code, 'AMBIGUOUS_SHIFT_SELECTION');

    // Ambiguous break_start without shiftId when 2 shifts are open -> 400 AMBIGUOUS_SHIFT_SELECTION
    const ambBrk = createMockRes();
    await punchHandler(
      createReq({ url: '/api/attendance/punch', token: empMultiToken, body: { action: 'break_start', idempotencyKey: 'idem_amb_brk_01' } }),
      ambBrk
    );
    assert.equal(ambBrk.statusCode, 400);
    assert.equal(ambBrk.body.code, 'AMBIGUOUS_SHIFT_SELECTION');

    // Server-derived break isPaid: NIGHT shift has punch_tracked -> client isPaidBreak: true MUST be ignored (isPaid === false)
    const nightIn = createMockRes();
    await punchHandler(
      createReq({ url: '/api/attendance/punch', token: empToken, body: { action: 'check-in', shiftId: 'NIGHT', location: { latitude: 13.0827, longitude: 80.2707, accuracy: 20, locationType: 'Office' } } }),
      nightIn
    );
    assert.equal(nightIn.statusCode, 200, JSON.stringify(nightIn.body));
    const spoofBrk = createMockRes();
    await punchHandler(
      createReq({
        url: '/api/attendance/punch',
        token: empToken,
        body: { action: 'break_start', shiftId: 'NIGHT', idempotencyKey: 'idem_spoof_paid_01', isPaidBreak: true },
      }),
      spoofBrk
    );
    assert.equal(spoofBrk.statusCode, 200, JSON.stringify(spoofBrk.body));
    const nightAtt = (await db.doc(`companies/${coId}/attendance/${nightIn.body.record.id}`).get()).data();
    assert.equal(nightAtt.breaks[0].isPaid, false);

    // MEDIUM-1: Retrying live break_start with same idempotencyKey and omitted eventTimestampMs returns 200 replay
    const retrySpoofBrk = createMockRes();
    await punchHandler(
      createReq({
        url: '/api/attendance/punch',
        token: empToken,
        body: { action: 'break_start', shiftId: 'NIGHT', idempotencyKey: 'idem_spoof_paid_01', isPaidBreak: true },
      }),
      retrySpoofBrk
    );
    assert.equal(retrySpoofBrk.statusCode, 200, JSON.stringify(retrySpoofBrk.body));
    assert.equal(retrySpoofBrk.body.breakId, spoofBrk.body.breakId);

    // =========================================================================
    // 4. Multi-Shift Absence Rollup Sync + Policy attendanceGoLiveDate Resolution
    // =========================================================================
    const pastMultiDate = '2026-12-22'; // Tuesday (non-weekly-off)
    // Assign AUTO_OT + DAY2 to EMP_MD1 for pastMultiDate as well
    await db.doc(`companies/${coId}/employees/EMP_MD1/shift_assignments/ASN_PM1`).set({
      assignmentId: 'ASN_PM1', companyId: coId, employeeId: 'EMP_MD1', shiftId: 'AUTO_OT',
      effectiveFrom: pastMultiDate, effectiveTo: pastMultiDate, effectiveToSortKey: pastMultiDate, slotOrder: 1,
    });
    await db.doc(`companies/${coId}/employees/EMP_MD1/shift_assignments/ASN_PM2`).set({
      assignmentId: 'ASN_PM2', companyId: coId, employeeId: 'EMP_MD1', shiftId: 'DAY2',
      effectiveFrom: pastMultiDate, effectiveTo: pastMultiDate, effectiveToSortKey: pastMultiDate, slotOrder: 2,
    });
    const absRes = await processCompanyAbsences({
      companyId: coId,
      targetDate: pastMultiDate,
      executedBy: 'ADM_D1',
      actorRole: 'admin',
    });
    assert.equal(absRes.status, 'completed');
    const rollupAbs = (await db.doc(`companies/${coId}/attendance/EMP_MD1_${pastMultiDate}`).get()).data();
    assert.ok(rollupAbs, 'multi_shift_rollup must be created on multi-shift absence marking');
    assert.equal(rollupAbs.recordKind, 'multi_shift_rollup');
    assert.equal(rollupAbs.status, 'Absent');
    assert.equal(rollupAbs.sourceShiftDocIds.length, 2);

    // HIGH-1 + Pending OT consistency: seed a Pending OT request for pastMultiDate AUTO_OT with stale 30m,
    // then approve regularization for 10h (600m -> 120m OT) and verify Pending OT updates to 120m AND rollup syncs.
    await db.doc(`companies/${coId}/overtime_requests/OT_STALE_REG`).set({
      id: 'OT_STALE_REG', companyId: coId, employeeId: 'EMP_MD1', employeeName: 'Emp Multi D1',
      managerEmployeeId: 'MGR_D1', date: pastMultiDate, shiftId: 'AUTO_OT',
      attendanceDocId: `EMP_MD1_${pastMultiDate}__AUTO_OT`,
      calculatedOvertimeMinutes: 30, requestedOvertimeMinutes: 30, approvedOvertimeMinutes: 0,
      netWorkedMinutes: 510, reason: 'Initial OT', status: 'Pending', appliedDate: pastMultiDate,
    });
    const multiRegSub = createMockRes();
    await approvalsHandler(
      createReq({
        url: '/api/approvals/action',
        token: empMultiToken,
        body: {
          action: 'submit_regularization',
          date: pastMultiDate,
          shiftId: 'AUTO_OT',
          punchType: 'Both (Full Day)',
          requestedCheckIn: '09:00 AM',
          requestedCheckOut: '07:00 PM', // 600m worked -> 120m OT
          category: 'Forgot Check-In / Check-Out',
          reason: 'Multi-shift reg sync test',
        },
      }),
      multiRegSub
    );
    assert.equal(multiRegSub.statusCode, 200, JSON.stringify(multiRegSub.body));
    const multiRegApp = createMockRes();
    await approvalsHandler(
      createReq({
        url: '/api/approvals/action',
        token: mgrToken,
        body: { entity: 'regularization', requestId: multiRegSub.body.request.id, decision: 'Approved', remarks: 'Approved multi-shift' },
      }),
      multiRegApp
    );
    assert.equal(multiRegApp.statusCode, 200, JSON.stringify(multiRegApp.body));
    const rollupAfterMultiReg = (await db.doc(`companies/${coId}/attendance/EMP_MD1_${pastMultiDate}`).get()).data();
    assert.equal(rollupAfterMultiReg.recordKind, 'multi_shift_rollup');
    assert.equal(rollupAfterMultiReg.workingMinutes, 600);
    const syncedOt = (await db.doc(`companies/${coId}/overtime_requests/OT_STALE_REG`).get()).data();
    assert.equal(syncedOt.calculatedOvertimeMinutes, 120);
    assert.equal(syncedOt.requestedOvertimeMinutes, 120);
    assert.equal(syncedOt.status, 'Approved'); // AUTO_OT has requiresApproval: false

    // Zero shift definitions in break location authorization -> clean 400 (never 500 TypeError)
    const { validateAndAuthorizeBreakLocation } = jiti('../api/attendance/_breakAndShiftEngine.ts');
    const locSafe = validateAndAuthorizeBreakLocation({
      rawLocation: null,
      empData: { geofenceEnabled: true },
      settings: {},
      policyVersion: null,
      shift: undefined,
    });
    assert.equal(locSafe, null);

    // Policy attendanceGoLiveDate overrides legacy settings: publish future goLiveDate and verify punch blocked
    const futureGoLive = new Date(dObj.getTime() + 5 * 86400_000).toISOString().slice(0, 10);
    await db.doc(`companies/${coId}/settings/attendance_policy/versions/APV_GOLIVE`).set({
      versionId: 'APV_GOLIVE',
      sequenceNumber: 99,
      effectiveFrom: todayRes,
      timezone: 'Asia/Kolkata',
      attendanceGoLiveDate: futureGoLive,
      weeklyOffDays: [0],
      holidays: [],
      defaultShiftId: 'AUTO_OT',
      shifts: [{ shiftId: 'AUTO_OT', code: 'AUTO_OT', name: 'Auto OT', startTime: '09:00', endTime: '17:00', isOvernight: false, maxShiftDurationMinutes: 720, gracePeriodMinutes: 15 }],
      createdAt: new Date().toISOString(),
    });
    const blockedGoLive = createMockRes();
    await punchHandler(
      createReq({
        url: '/api/attendance/punch',
        token: empToken,
        body: { action: 'check-out', shiftId: 'NIGHT', location: { latitude: 13.0827, longitude: 80.2707, accuracy: 20, locationType: 'Office' } },
      }),
      blockedGoLive
    );
    assert.equal(blockedGoLive.statusCode, 400);
    assert.match(String(blockedGoLive.body?.error || ''), /Attendance Go-Live Date/i);
  }
);
