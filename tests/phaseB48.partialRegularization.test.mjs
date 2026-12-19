import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const jiti = require('jiti')(import.meta.url);

const hasEmulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST);

function parseHostPort(raw, defaultHost, defaultPort) {
  if (!raw) return { host: defaultHost, port: defaultPort };
  const [host, port] = raw.split(':');
  return { host: host || defaultHost, port: Number(port || defaultPort) };
}

async function callApi(handler, { method = 'POST', token, body }) {
  let statusCode = 200;
  let jsonBody = null;
  const req = {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body,
    query: {},
    socket: { remoteAddress: '127.0.0.1' },
  };
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    setHeader() {},
    json(payload) {
      jsonBody = payload;
      return this;
    },
    send(payload) {
      if (typeof payload === 'string') {
        try {
          jsonBody = JSON.parse(payload);
        } catch {
          jsonBody = payload;
        }
      } else {
        jsonBody = payload;
      }
      return this;
    },
    end(payload) {
      if (payload !== undefined) {
        try {
          jsonBody = typeof payload === 'string' ? JSON.parse(payload) : payload;
        } catch {
          jsonBody = payload;
        }
      }
      return this;
    },
  };
  await handler(req, res);
  return { statusCode, body: jsonBody };
}

test('RegularizationModal preserves existing punches read-only and queries selected date', () => {
  const modalSrc = fs.readFileSync(
    path.resolve('src/components/attendance/RegularizationModal.tsx'),
    'utf8'
  );
  assert.ok(modalSrc.includes('getAttendanceRecords'));
  assert.ok(modalSrc.includes('isCheckInLocked'));
  assert.ok(modalSrc.includes('isCheckOutLocked'));
  assert.ok(modalSrc.includes('readOnly={isCheckInLocked}'));
  assert.ok(modalSrc.includes('disabled={isCheckInLocked}'));
  assert.ok(modalSrc.includes('readOnly={isCheckOutLocked}'));
  assert.ok(modalSrc.includes('Preserved'));
});

test(
  'Emulator: Partial punch regularization preserves existing punches, rejects invalid order, blocks duplicates, and leaves rejected attendance unchanged',
  { skip: !hasEmulator },
  async () => {
    const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'attendancemsir';
    const { host: authHost, port: authPort } = parseHostPort(process.env.FIREBASE_AUTH_EMULATOR_HOST, '127.0.0.1', 9099);

    const { getAdminAuth, getAdminDb } = jiti('../api/_lib/firebaseAdmin.ts');
    const approvalsHandler = jiti('../api/approvals/action.ts').default;
    const adminDb = getAdminDb();
    const adminAuth = getAdminAuth();
    const { initializeApp, deleteApp } = jiti('firebase/app');
    const { getAuth, connectAuthEmulator, signInWithCustomToken } = jiti('firebase/auth');

    const suffix = `B48_${Date.now()}`;
    const compId = `COMP_${suffix}`;
    const uidEmp = `uid_emp_${suffix}`;
    const uidAdm = `uid_adm_${suffix}`;
    const apps = [];

    const signInIdToken = async (name, uid, claims) => {
      await adminAuth.createUser({ uid }).catch(() => {});
      await adminAuth.setCustomUserClaims(uid, claims);
      const customToken = await adminAuth.createCustomToken(uid, claims);
      const app = initializeApp({ apiKey: 'emulator-key', projectId: PROJECT_ID }, `${name}_${suffix}`);
      apps.push(app);
      const auth = getAuth(app);
      connectAuthEmulator(auth, `http://${authHost}:${authPort}`, { disableWarnings: true });
      const cred = await signInWithCustomToken(auth, customToken);
      return cred.user.getIdToken();
    };

    try {
      await adminDb.doc(`companies/${compId}`).set({
        companyId: compId,
        companyName: 'B48 Test Co',
        status: 'Active',
      });
      await adminDb.doc(`companies/${compId}/employees/EMP01`).set({
        companyId: compId,
        employeeId: 'EMP01',
        fullName: 'Employee One',
        department: 'Operations',
        joiningDate: '2024-01-01',
        status: 'Active',
        role: 'employee',
        authUid: uidEmp,
      });
      await adminDb.doc(`companies/${compId}/employees/ADMIN01`).set({
        companyId: compId,
        employeeId: 'ADMIN01',
        fullName: 'Admin One',
        department: 'HR',
        joiningDate: '2024-01-01',
        status: 'Active',
        role: 'admin',
        isAdmin: true,
        authUid: uidAdm,
      });

      const empToken = await signInIdToken('emp', uidEmp, {
        companyId: compId,
        employeeId: 'EMP01',
        role: 'employee',
      });
      const admToken = await signInIdToken('adm', uidAdm, {
        companyId: compId,
        employeeId: 'ADMIN01',
        role: 'admin',
      });

      // 1. Existing check-in (06:47 PM) + missing check-out
      const d1 = '2026-12-15';
      await adminDb.doc(`companies/${compId}/attendance/EMP01_${d1}`).set({
        id: `EMP01_${d1}`,
        companyId: compId,
        employeeId: 'EMP01',
        employeeName: 'Employee One',
        date: d1,
        checkIn: '06:47 PM',
        checkInTimestampMs: 1797340669000,
        checkOut: null,
        location: 'Work From Home',
        status: 'Half Day Leave',
      });

      // Reject check-out earlier than existing check-in (05:30 PM < 06:47 PM)
      const invalidOrder = await callApi(approvalsHandler, {
        token: empToken,
        body: {
          action: 'submit_regularization',
          date: d1,
          punchType: 'Missed Check Out',
          requestedCheckIn: '09:00 AM',
          requestedCheckOut: '05:30 PM',
          category: 'Forgot Punch',
          reason: 'Forgot to check out after shift.',
        },
      });
      assert.equal(invalidOrder.statusCode, 400);

      // Valid check-out (08:30 PM) even if client sent stale 09:00 AM checkIn -> backend preserves 06:47 PM
      const sub1 = await callApi(approvalsHandler, {
        token: empToken,
        body: {
          action: 'submit_regularization',
          date: d1,
          punchType: 'Missed Check Out',
          requestedCheckIn: '09:00 AM',
          requestedCheckOut: '08:30 PM',
          category: 'Forgot Punch',
          reason: 'Forgot to check out at 8:30 PM.',
        },
      });
      assert.equal(sub1.statusCode, 200, JSON.stringify(sub1.body));
      assert.equal(sub1.body.request.requestedCheckIn, '06:47 PM');
      assert.equal(sub1.body.request.requestedCheckOut, '08:30 PM');

      // 6. Duplicate submission for same date must fail with 409
      const dup1 = await callApi(approvalsHandler, {
        token: empToken,
        body: {
          action: 'submit_regularization',
          date: d1,
          punchType: 'Missed Check Out',
          requestedCheckIn: '06:47 PM',
          requestedCheckOut: '08:45 PM',
          category: 'Forgot Punch',
          reason: 'Duplicate attempt.',
        },
      });
      assert.equal(dup1.statusCode, 409);

      // Approve partial Missed Check Out -> preserves original check-in timestamp & location
      const app1 = await callApi(approvalsHandler, {
        token: admToken,
        body: {
          action: 'decide',
          entity: 'regularization',
          requestId: sub1.body.request.id,
          decision: 'Approved',
          remarks: 'Verified WFH punch',
        },
      });
      assert.equal(app1.statusCode, 200);
      const att1 = (await adminDb.doc(`companies/${compId}/attendance/EMP01_${d1}`).get()).data();
      assert.equal(att1.checkIn, '06:47 PM');
      assert.equal(att1.checkInTimestampMs, 1797340669000);
      assert.equal(att1.location, 'Work From Home');
      assert.equal(att1.checkOut, '08:30 PM');
      assert.equal(att1.workingMinutes, 103);
      assert.equal(att1.status, 'Present');

      // 2. Existing check-out (06:15 PM) + missing check-in (Missed Check In)
      const d2 = '2026-12-14';
      await adminDb.doc(`companies/${compId}/attendance/EMP01_${d2}`).set({
        id: `EMP01_${d2}`,
        companyId: compId,
        employeeId: 'EMP01',
        employeeName: 'Employee One',
        date: d2,
        checkIn: '',
        checkOut: '06:15 PM',
        checkOutLocation: 'Office HQ',
        status: 'Absent',
      });
      const sub2 = await callApi(approvalsHandler, {
        token: empToken,
        body: {
          action: 'submit_regularization',
          date: d2,
          punchType: 'Missed Check In',
          requestedCheckIn: '09:15 AM',
          requestedCheckOut: '05:30 PM',
          category: 'Biometric Device Glitch',
          reason: 'Biometric reader offline in morning.',
        },
      });
      assert.equal(sub2.statusCode, 200);
      assert.equal(sub2.body.request.requestedCheckIn, '09:15 AM');
      assert.equal(sub2.body.request.requestedCheckOut, '06:15 PM');

      const app2 = await callApi(approvalsHandler, {
        token: admToken,
        body: {
          action: 'decide',
          entity: 'regularization',
          requestId: sub2.body.request.id,
          decision: 'Approved',
        },
      });
      assert.equal(app2.statusCode, 200);
      const att2 = (await adminDb.doc(`companies/${compId}/attendance/EMP01_${d2}`).get()).data();
      assert.equal(att2.checkIn, '09:15 AM');
      assert.equal(att2.checkOut, '06:15 PM');
      assert.equal(att2.checkOutLocation, 'Office HQ');
      assert.equal(att2.status, 'Present');

      // 3. Both punches missing (Both Full Day)
      const d3 = '2026-12-11';
      const sub3 = await callApi(approvalsHandler, {
        token: empToken,
        body: {
          action: 'submit_regularization',
          date: d3,
          punchType: 'Both (Full Day)',
          requestedCheckIn: '09:00 AM',
          requestedCheckOut: '05:30 PM',
          category: 'On-Duty Client Visit',
          reason: 'Full day client calibration visit.',
        },
      });
      assert.equal(sub3.statusCode, 200);
      const app3 = await callApi(approvalsHandler, {
        token: admToken,
        body: {
          action: 'decide',
          entity: 'regularization',
          requestId: sub3.body.request.id,
          decision: 'Approved',
        },
      });
      assert.equal(app3.statusCode, 200);
      const att3 = (await adminDb.doc(`companies/${compId}/attendance/EMP01_${d3}`).get()).data();
      assert.equal(att3.checkIn, '09:00 AM');
      assert.equal(att3.checkOut, '05:30 PM');
      assert.equal(att3.workingMinutes, 510);
      assert.equal(att3.status, 'Present');

      // 4. Rejected regularization leaves original attendance unchanged
      const d4 = '2026-12-10';
      await adminDb.doc(`companies/${compId}/attendance/EMP01_${d4}`).set({
        id: `EMP01_${d4}`,
        companyId: compId,
        employeeId: 'EMP01',
        employeeName: 'Employee One',
        date: d4,
        checkIn: '11:00 AM',
        checkOut: null,
        status: 'Half Day Leave',
      });
      const sub4 = await callApi(approvalsHandler, {
        token: empToken,
        body: {
          action: 'submit_regularization',
          date: d4,
          punchType: 'Missed Check Out',
          requestedCheckIn: '11:00 AM',
          requestedCheckOut: '06:00 PM',
          category: 'Forgot Punch',
          reason: 'Forgot checkout.',
        },
      });
      assert.equal(sub4.statusCode, 200);
      const rej4 = await callApi(approvalsHandler, {
        token: admToken,
        body: {
          action: 'decide',
          entity: 'regularization',
          requestId: sub4.body.request.id,
          decision: 'Rejected',
          remarks: 'Not verified',
        },
      });
      assert.equal(rej4.statusCode, 200);
      const att4 = (await adminDb.doc(`companies/${compId}/attendance/EMP01_${d4}`).get()).data();
      assert.equal(att4.checkIn, '11:00 AM');
      assert.equal(att4.checkOut, null);
      assert.equal(att4.status, 'Half Day Leave');
    } finally {
      for (const app of apps) {
        await deleteApp(app).catch(() => {});
      }
    }
  }
);
