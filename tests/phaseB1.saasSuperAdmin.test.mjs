import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { assertFails, assertSucceeds, initializeTestEnvironment } from '@firebase/rules-unit-testing';

const require = createRequire(import.meta.url);
const jiti = require('jiti')(import.meta.url);
const unwrapDefault = (m) => (m && typeof m === 'object' && 'default' in m ? m.default : m);

const hasEmulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST);

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    headers: {},
    status(c) {
      this.statusCode = c;
      return this;
    },
    setHeader(k, v) {
      this.headers[k] = v;
      return this;
    },
    json(p) {
      this.body = p;
      return this;
    },
    send(p) {
      this.body = typeof p === 'string' ? JSON.parse(p) : p;
      return this;
    },
    end() {
      return this;
    },
  };
  return res;
}

async function callApi(handler, { method = 'POST', url = '', query = {}, body = {}, token = null } = {}) {
  const req = {
    method,
    url,
    query,
    body,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      'x-forwarded-for': '127.0.0.1',
    },
  };
  const res = makeRes();
  await handler(req, res);
  return res;
}

async function exchangeCustomToken(customToken) {
  const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  const r = await fetch(`http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=demo`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: customToken, returnSecureToken: true }),
  });
  const data = await r.json();
  if (!r.ok || !data.idToken) {
    throw new Error(`Token exchange failed: ${JSON.stringify(data)}`);
  }
  return data.idToken;
}

test(
  'Phase B1 Emulator Suite: Account API consolidation, Super Admin CLI & auth, Tenant Create/Suspend/Activate, Rules & API Isolation',
  { skip: !hasEmulator && 'Firebase Emulators not active' },
  async () => {
    const adminMod = jiti('../api/_lib/firebaseAdmin.ts');
    const accountHandler = unwrapDefault(jiti('../api/auth/account.ts'));
    const loginHandler = unwrapDefault(jiti('../api/auth/login.ts'));
    const saasHandler = unwrapDefault(jiti('../api/saas/index.ts'));
    const adminEmpHandler = unwrapDefault(jiti('../api/admin/employees.ts'));

    const db = adminMod.getAdminDb();
    const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'attendancemsir';
    const [fsHost, fsPort] = process.env.FIRESTORE_EMULATOR_HOST.split(':');
    const [stHost, stPort] = (process.env.FIREBASE_STORAGE_EMULATOR_HOST || '127.0.0.1:9199').split(':');

    const testEnv = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: { host: fsHost, port: Number(fsPort), rules: fs.readFileSync('firestore.rules', 'utf8') },
      storage: { host: stHost, port: Number(stPort), rules: fs.readFileSync('storage.rules', 'utf8') },
    });

    try {
      // 1. Provision initial Super Admin via CLI script (no public signup)
      const saId = `SA_${Date.now()}`;
      const cliOut = execFileSync(
        'node',
        ['scripts/provision-super-admin.mjs', '--id', saId, '--name', 'Platform Root'],
        { encoding: 'utf8', env: { ...process.env, FIREBASE_PROJECT_ID: PROJECT_ID } }
      );
      const pwdMatch = cliOut.match(/One-Time Password:\s+(\S+)/);
      assert.ok(pwdMatch && pwdMatch[1], 'CLI must output one-time CSPRNG password');
      const saTempPwd = pwdMatch[1];

      // Super Admin logs in via PLATFORM -> mustChangePassword=true
      const saLogin1 = await callApi(loginHandler, {
        body: { companyCode: 'PLATFORM', loginId: saId, password: saTempPwd },
      });
      assert.equal(saLogin1.statusCode, 200);
      assert.equal(saLogin1.body.mustChangePassword, true);
      const saToken1 = await exchangeCustomToken(saLogin1.body.customToken);

      // Super Admin rotates password via consolidated /api/auth/account?op=change-password
      const saNewPwd = 'SuperStrong#2026!';
      const saChangeRes = await callApi(accountHandler, {
        url: '/api/auth/change-password',
        token: saToken1,
        body: { currentPassword: saTempPwd, newPassword: saNewPwd },
      });
      assert.equal(saChangeRes.statusCode, 200);
      const saToken2 = await exchangeCustomToken(saChangeRes.body.customToken);

      // Super Admin cannot call tenant endpoints (strict separation)
      const saTenantBlocked = await callApi(adminEmpHandler, {
        token: saToken2,
        body: { action: 'create', payload: { employeeId: 'E1', fullName: 'Test' } },
      });
      assert.equal(saTenantBlocked.statusCode, 403);

      // Unauthenticated cannot call /api/saas
      const unauthSaas = await callApi(saasHandler, { method: 'GET' });
      assert.equal(unauthSaas.statusCode, 401);

      // 2. Super Admin creates a new company + provisions Company Admin
      const compId = `B1CO_${String(Date.now()).slice(-6)}`;
      const createRes = await callApi(saasHandler, {
        token: saToken2,
        body: {
          action: 'create_company',
          companyId: compId,
          companyName: 'B1 Test Calibration Pvt Ltd',
          packageType: 'HRMS + Claims',
          adminEmployeeId: 'ADMIN',
          adminName: 'B1 Admin',
        },
      });
      assert.equal(createRes.statusCode, 201);
      assert.equal(createRes.body.company.status, 'Active');
      assert.equal(createRes.body.company.claimsEnabled, true);
      assert.equal(createRes.body.adminProvisioning.mustChangePassword, true);
      const adminTempPwd = createRes.body.adminProvisioning.tempPassword;

      // Duplicate company creation rejected with 409 (idempotent safety)
      const dupCreate = await callApi(saasHandler, {
        token: saToken2,
        body: { action: 'create_company', companyId: compId, companyName: 'Dup' },
      });
      assert.equal(dupCreate.statusCode, 409);

      // Company directory lists created company
      const listRes = await callApi(saasHandler, {
        method: 'GET',
        token: saToken2,
        query: { action: 'list_companies' },
      });
      assert.equal(listRes.statusCode, 200);
      assert.ok(listRes.body.companies.some((c) => c.companyId === compId && c.status === 'Active'));

      // 3. Company Admin logs in, rotates password via /api/auth/account, and updates profile via /api/auth/account
      const admLogin = await callApi(loginHandler, {
        body: { companyCode: compId, loginId: 'ADMIN', password: adminTempPwd },
      });
      assert.equal(admLogin.statusCode, 200);
      assert.equal(admLogin.body.mustChangePassword, true);
      const admToken1 = await exchangeCustomToken(admLogin.body.customToken);

      const admNewPwd = 'CompanyAdmin#2026';
      const admRot = await callApi(accountHandler, {
        url: '/api/auth/change-password',
        query: { op: 'change-password' },
        token: admToken1,
        body: { currentPassword: adminTempPwd, newPassword: admNewPwd },
      });
      assert.equal(admRot.statusCode, 200);
      const admToken2 = await exchangeCustomToken(admRot.body.customToken);

      const admProfile = await callApi(accountHandler, {
        url: '/api/profile/update',
        query: { op: 'profile-update' },
        token: admToken2,
        body: { phone: '+91 98765 43210' },
      });
      assert.equal(admProfile.statusCode, 200);

      // Company Admin CANNOT access Super Admin APIs (403)
      const admSaasBlocked = await callApi(saasHandler, { method: 'GET', token: admToken2 });
      assert.equal(admSaasBlocked.statusCode, 403);

      // Firestore rules allow active Company Admin read, deny direct sys_super_admins read
      const admEmpSnap = await db.doc(`companies/${compId}/employees/ADMIN`).get();
      const admUid = admEmpSnap.data().authUid;
      const admCtx = testEnv.authenticatedContext(admUid, {
        companyId: compId,
        employeeId: 'ADMIN',
        role: 'admin',
        authVersion: admEmpSnap.data().authVersion,
      });
      await assertSucceeds(admCtx.firestore().doc(`companies/${compId}`).get());
      await assertFails(admCtx.firestore().doc(`sys_super_admins/${saId}`).get());

      // 4. Suspend Company -> blocks Login, Backend APIs, Firestore Rules, and Storage Rules (data preserved)
      const suspRes = await callApi(saasHandler, {
        token: saToken2,
        body: { action: 'suspend_company', companyId: compId, reason: 'Billing overdue' },
      });
      assert.equal(suspRes.statusCode, 200);
      assert.equal(suspRes.body.company.status, 'Suspended');

      // Login blocked
      const suspLogin = await callApi(loginHandler, {
        body: { companyCode: compId, loginId: 'ADMIN', password: admNewPwd },
      });
      assert.equal(suspLogin.statusCode, 401);

      // Existing token blocked on backend API (403)
      const suspApi = await callApi(accountHandler, {
        url: '/api/profile/update',
        token: admToken2,
        body: { phone: '+91 99999 00000' },
      });
      assert.equal(suspApi.statusCode, 403);

      // Firestore & Storage rules block suspended tenant
      await assertFails(admCtx.firestore().doc(`companies/${compId}`).get());
      await assertFails(
        admCtx.storage().ref(`companies/${compId}/avatars/ADMIN/pic.png`).put(Buffer.from('png'), { contentType: 'image/png' })
      );

      // Data preserved in Firestore
      assert.equal((await db.doc(`companies/${compId}/employees/ADMIN`).get()).exists, true);

      // 5. Activate Company -> restores Login, Backend APIs, Firestore Rules, and Storage Rules
      const actRes = await callApi(saasHandler, {
        token: saToken2,
        body: { action: 'activate_company', companyId: compId },
      });
      assert.equal(actRes.statusCode, 200);
      assert.equal(actRes.body.company.status, 'Active');

      const restoredLogin = await callApi(loginHandler, {
        body: { companyCode: compId, loginId: 'ADMIN', password: admNewPwd },
      });
      assert.equal(restoredLogin.statusCode, 200);
      await assertSucceeds(admCtx.firestore().doc(`companies/${compId}`).get());

      // 6. Reset Company Admin password by Super Admin
      const rstRes = await callApi(saasHandler, {
        token: saToken2,
        body: { action: 'reset_company_admin_password', companyId: compId, adminEmployeeId: 'ADMIN' },
      });
      assert.equal(rstRes.statusCode, 200);
      assert.ok(rstRes.body.tempPassword);

      // 7. Audit logs recorded for SaaS mutations & Company Admin cannot read/write platform audit logs
      const auditSnap = await db
        .collection('companies/PLATFORM/audit_logs')
        .where('targetId', '==', compId)
        .get();
      const actions = auditSnap.docs.map((d) => d.data().action);
      assert.ok(actions.includes('SAAS_COMPANY_CREATED'));
      assert.ok(actions.includes('SAAS_COMPANY_SUSPENDED'));
      assert.ok(actions.includes('SAAS_COMPANY_ACTIVATED'));
      await assertFails(admCtx.firestore().collection(`companies/PLATFORM/audit_logs`).get());
      await assertFails(admCtx.firestore().doc(`companies/PLATFORM/audit_logs/FAKE`).set({ action: 'X' }));

      // 8. Provisioning reliability: Auth rollback when Firestore transaction fails (zero orphaned Auth users)
      const failCompId = `B1FAIL_${String(Date.now()).slice(-5)}`;
      const auth = adminMod.getAdminAuth();
      const origRunTx = db.runTransaction.bind(db);
      let injected = false;
      db.runTransaction = async (...args) => {
        if (!injected) {
          injected = true;
          throw new Error('Simulated Firestore failure after Auth createUser');
        }
        return origRunTx(...args);
      };
      try {
        const failRes = await callApi(saasHandler, {
          token: saToken2,
          body: {
            action: 'create_company',
            companyId: failCompId,
            companyName: 'Rollback Test Co',
          },
        });
        assert.equal(failRes.statusCode, 500);
      } finally {
        db.runTransaction = origRunTx;
      }
      assert.equal((await db.doc(`companies/${failCompId}`).get()).exists, false);
      await assert.rejects(() => auth.getUserByEmail(`admin.${failCompId.toLowerCase()}@auth.atenhr.invalid`));
    } finally {
      await testEnv.cleanup();
    }
  }
);
