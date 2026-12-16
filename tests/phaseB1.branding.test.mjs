import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { assertFails, assertSucceeds, initializeTestEnvironment } from '@firebase/rules-unit-testing';

const require = createRequire(import.meta.url);
const jiti = require('jiti')(import.meta.url);
const unwrapDefault = (m) => (m && typeof m === 'object' && 'default' in m ? m.default : m);

const hasEmulator = Boolean(
  process.env.FIRESTORE_EMULATOR_HOST &&
    process.env.FIREBASE_AUTH_EMULATOR_HOST &&
    process.env.FIREBASE_STORAGE_EMULATOR_HOST
);

const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const JPEG_MAGIC_BASE64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]).toString('base64');
const WEBP_MAGIC_BASE64 = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.from([0x10, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP'),
  Buffer.from([0x56, 0x50, 0x38, 0x20]),
]).toString('base64');

function makeRes() {
  return {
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
}

async function callApi(handler, { method = 'POST', url = '', query = {}, body = {}, token = null, ip = '127.0.0.1' } = {}) {
  const req = {
    method,
    url,
    query,
    body,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      'x-forwarded-for': ip,
    },
  };
  const res = makeRes();
  await handler(req, res);
  return res;
}

test('Unit: Branding magic-byte validation rejects SVG, external URLs, empty, and oversized >2MB payloads', async () => {
  const brandingMod = jiti('../api/saas/_branding.ts');
  const { validateAndDecodeLogoPayload, detectImageFormatFromBuffer } = brandingMod;

  const pngRes = validateAndDecodeLogoPayload({ dataBase64: PNG_1X1_BASE64 });
  assert.equal(pngRes.ok, true);
  assert.equal(pngRes.value.contentType, 'image/png');
  assert.equal(pngRes.value.extension, 'png');

  const jpgRes = validateAndDecodeLogoPayload({ dataBase64: JPEG_MAGIC_BASE64 });
  assert.equal(jpgRes.ok, true);
  assert.equal(jpgRes.value.contentType, 'image/jpeg');
  assert.equal(jpgRes.value.extension, 'jpg');

  const webpRes = validateAndDecodeLogoPayload({ dataBase64: WEBP_MAGIC_BASE64 });
  assert.equal(webpRes.ok, true);
  assert.equal(webpRes.value.contentType, 'image/webp');
  assert.equal(webpRes.value.extension, 'webp');

  const svgBase64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64');
  const svgRes = validateAndDecodeLogoPayload({ dataBase64: svgBase64 });
  assert.equal(svgRes.ok, false);

  const extUrlRes = validateAndDecodeLogoPayload({ logoUrl: 'https://evil.example/logo.png', dataBase64: PNG_1X1_BASE64 });
  assert.equal(extUrlRes.ok, false);

  const oversizedBuf = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(2 * 1024 * 1024 + 10)]);
  const oversizedRes = validateAndDecodeLogoPayload({ dataBase64: oversizedBuf.toString('base64') });
  assert.equal(oversizedRes.ok, false);

  assert.equal(detectImageFormatFromBuffer(Buffer.from('not-an-image')), null);
});

test('Phase B1 Branding Integration (Firestore, Storage Rules, Super Admin API, Public Branding Lookup)', { skip: !hasEmulator }, async (t) => {
  const adminMod = jiti('../api/_lib/firebaseAdmin.ts');
  const saasHandler = unwrapDefault(jiti('../api/saas/index.ts'));
  const loginHandler = unwrapDefault(jiti('../api/auth/login.ts'));
  const brandingMod = jiti('../api/saas/_branding.ts');

  const db = adminMod.getAdminDb();
  const auth = adminMod.getAdminAuth();
  const bucket = adminMod.getAdminStorageBucket();

  const [fsHost, fsPort] = process.env.FIRESTORE_EMULATOR_HOST.split(':');
  const [stHost, stPort] = process.env.FIREBASE_STORAGE_EMULATOR_HOST.replace(/^https?:\/\//, '').split(':');

  const testEnv = await initializeTestEnvironment({
    projectId: process.env.FIREBASE_PROJECT_ID || 'attendancemsir',
    firestore: {
      host: fsHost,
      port: Number(fsPort),
      rules: fs.readFileSync('firestore.rules', 'utf8'),
    },
    storage: {
      host: stHost,
      port: Number(stPort),
      rules: fs.readFileSync('storage.rules', 'utf8'),
    },
  });

  // Provision a Super Admin for test
  const saId = 'SA_BRAND_TEST';
  const saEmail = 'sa.sa_brand_test@auth.atenhr.invalid';
  let saUid;
  try {
    const existing = await auth.getUserByEmail(saEmail);
    saUid = existing.uid;
  } catch {
    const created = await auth.createUser({ email: saEmail, password: 'TestStrong#Password1', displayName: 'Brand SA' });
    saUid = created.uid;
  }
  await auth.setCustomUserClaims(saUid, { role: 'super_admin', superAdminId: saId, authVersion: 1, mustChangePassword: false });
  await db.doc(`sys_super_admins/${saId}`).set({
    superAdminId: saId,
    role: 'super_admin',
    authUid: saUid,
    authVersion: 1,
    status: 'Active',
    mustChangePassword: false,
  });

  const exchangeEmailPassword = async (email, password) => {
    const r = await fetch(
      `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, returnSecureToken: true }),
      }
    );
    const data = await r.json();
    return data.idToken;
  };

  const saToken = await exchangeEmailPassword(saEmail, 'TestStrong#Password1');

  await t.test('1. Create company WITH logo and WITHOUT logo', async () => {
    const suffix = Date.now().toString().slice(-5);
    const withLogoId = `BRW${suffix}`;
    const noLogoId = `BRN${suffix}`;

    const r1 = await callApi(saasHandler, {
      token: saToken,
      body: {
        action: 'create_company',
        companyId: withLogoId,
        companyName: 'With Logo Corp',
        packageType: 'HRMS Standard',
        logo: { fileName: 'logo.png', contentType: 'image/png', dataBase64: PNG_1X1_BASE64 },
      },
    });
    assert.equal(r1.statusCode, 201);
    assert.equal(r1.body.company.branding.logoPath, `company-branding/${withLogoId}/logo-1.png`);
    assert.equal(r1.body.company.branding.logoVersion, 1);

    const [exists] = await bucket.file(`company-branding/${withLogoId}/logo-1.png`).exists();
    assert.equal(exists, true);

    const r2 = await callApi(saasHandler, {
      token: saToken,
      body: {
        action: 'create_company',
        companyId: noLogoId,
        companyName: 'No Logo Corp',
        packageType: 'HRMS Standard',
      },
    });
    assert.equal(r2.statusCode, 201);
    assert.equal(r2.body.company.branding, null);

    // Reject SVG on create
    const svgBase64 = Buffer.from('<svg></svg>').toString('base64');
    const rBad = await callApi(saasHandler, {
      token: saToken,
      body: {
        action: 'create_company',
        companyId: `BRBAD${suffix}`,
        companyName: 'Bad Logo',
        logo: { dataBase64: svgBase64 },
      },
    });
    assert.equal(rBad.statusCode, 400);

    // Public branding lookup
    const pub1 = await callApi(loginHandler, {
      method: 'GET',
      query: { op: 'branding', companyCode: withLogoId },
    });
    assert.equal(pub1.statusCode, 200);
    assert.equal(pub1.body.found, true);
    assert.equal(pub1.body.branding.displayName, 'With Logo Corp');
    assert.equal(pub1.body.branding.logoPath, `company-branding/${withLogoId}/logo-1.png`);
    assert.equal(pub1.body.branding.status, undefined);
    assert.equal(pub1.body.branding.packageType, undefined);
    assert.equal(pub1.body.branding.adminEmployeeId, undefined);

    const pub2 = await callApi(loginHandler, {
      method: 'GET',
      query: { op: 'branding', companyCode: noLogoId },
    });
    assert.equal(pub2.statusCode, 200);
    assert.equal(pub2.body.found, true);
    assert.equal(pub2.body.branding.logoPath, null);

    // Replace logo -> version 2, old v1 deleted
    const rReplace = await callApi(saasHandler, {
      token: saToken,
      body: {
        action: 'upload_company_logo',
        companyId: withLogoId,
        logo: { dataBase64: JPEG_MAGIC_BASE64 },
      },
    });
    assert.equal(rReplace.statusCode, 200);
    assert.equal(rReplace.body.branding.logoPath, `company-branding/${withLogoId}/logo-2.jpg`);
    assert.equal(rReplace.body.branding.logoVersion, 2);

    const [v1Exists] = await bucket.file(`company-branding/${withLogoId}/logo-1.png`).exists();
    const [v2Exists] = await bucket.file(`company-branding/${withLogoId}/logo-2.jpg`).exists();
    assert.equal(v1Exists, false);
    assert.equal(v2Exists, true);

    // Cross-tenant delete guard
    await brandingMod.deleteCompanyLogoObject(noLogoId, `company-branding/${withLogoId}/logo-2.jpg`);
    const [stillExists] = await bucket.file(`company-branding/${withLogoId}/logo-2.jpg`).exists();
    assert.equal(stillExists, true);

    // Remove logo -> restores AtomSI default
    const rRemove = await callApi(saasHandler, {
      token: saToken,
      body: { action: 'remove_company_logo', companyId: withLogoId },
    });
    assert.equal(rRemove.statusCode, 200);
    assert.equal(rRemove.body.branding, null);
    const [afterRemoveExists] = await bucket.file(`company-branding/${withLogoId}/logo-2.jpg`).exists();
    assert.equal(afterRemoveExists, false);
  });

  await t.test('2. Non-Super Admin cannot upload or remove company logos', async () => {
    const empEmail = 'admin.msir.brand@auth.atenhr.invalid';
    let empUid;
    try {
      empUid = (await auth.getUserByEmail(empEmail)).uid;
    } catch {
      empUid = (await auth.createUser({ email: empEmail, password: 'EmpStrong#Password1' })).uid;
    }
    await auth.setCustomUserClaims(empUid, {
      companyId: 'MSIR',
      employeeId: 'ADMIN',
      role: 'admin',
      authVersion: 1,
    });
    const empToken = await exchangeEmailPassword(empEmail, 'EmpStrong#Password1');
    const r = await callApi(saasHandler, {
      token: empToken,
      body: { action: 'upload_company_logo', companyId: 'MSIR', logo: { dataBase64: PNG_1X1_BASE64 } },
    });
    assert.ok(r.statusCode === 401 || r.statusCode === 403);
  });

  await t.test('3. Storage rules enforce public read ONLY on versioned logos and deny all client writes', async () => {
    const targetPath = 'company-branding/RULES_TEST/logo-1.png';
    const bucketUrl = `gs://${bucket.name}`;
    await bucket.file(targetPath).save(Buffer.from(PNG_1X1_BASE64, 'base64'), {
      metadata: { contentType: 'image/png' },
    });

    const unauthCtx = testEnv.unauthenticatedContext();
    const unauthStorage = unauthCtx.storage(bucketUrl);
    await assertSucceeds(unauthStorage.ref(targetPath).getDownloadURL());
    await assertFails(unauthStorage.ref('company-branding/RULES_TEST/not-a-logo.txt').getDownloadURL());
    await assertFails(unauthStorage.ref(targetPath).put(new Uint8Array([1, 2, 3]), { contentType: 'image/png' }));

    const companyAdminCtx = testEnv.authenticatedContext('admin_uid', {
      companyId: 'RULES_TEST',
      employeeId: 'ADMIN',
      role: 'admin',
      authVersion: 1,
    });
    await assertFails(
      companyAdminCtx.storage(bucketUrl).ref('company-branding/RULES_TEST/logo-2.png').put(new Uint8Array([1, 2, 3]), { contentType: 'image/png' })
    );
  });

  await testEnv.cleanup();
});
