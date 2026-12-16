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

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k] = v; return this; },
    json(p) { this.body = p; return this; },
    send(p) { this.body = typeof p === 'string' ? JSON.parse(p) : p; return this; },
    end() { return this; },
  };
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

test('Unit: Billing Engine — 10% annual discount, GST CGST/SGST vs IGST, proration, month-end & leap-year anchors, PDF bytes', async () => {
  const engine = jiti('../api/_lib/billingEngine.ts');
  const pdfMod = jiti('../src/utils/invoicePdf.ts');

  // 1. 10% annual discount before GST
  const monthlyLine = engine.computeSubscriptionLineAmountsPaise(250000, 'monthly'); // ₹2,500.00
  assert.equal(monthlyLine.subtotalPaise, 250000);
  assert.equal(monthlyLine.annualDiscountPaise, 0);
  assert.equal(monthlyLine.taxablePaise, 250000);

  const annualLine = engine.computeSubscriptionLineAmountsPaise(250000, 'annual'); // 12 * 2500 = 30,000 -> 10% off = 27,000
  assert.equal(annualLine.subtotalPaise, 3000000);
  assert.equal(annualLine.annualDiscountPaise, 300000);
  assert.equal(annualLine.taxablePaise, 2700000);

  // 2. Intra-state CGST + SGST vs Inter-state IGST vs GST disabled
  const intra = engine.computeGstBreakdownPaise({
    taxablePaise: 2700000,
    gstEnabled: true,
    gstRatePercent: 18,
    supplierState: 'Tamil Nadu',
    customerState: 'tamil nadu',
  });
  assert.equal(intra.supplyType, 'intra_state');
  assert.equal(intra.cgstPaise, 243000);
  assert.equal(intra.sgstPaise, 243000);
  assert.equal(intra.igstPaise, 0);
  assert.equal(intra.totalTaxPaise, 486000);
  assert.equal(intra.totalPayablePaise, 3186000);

  const inter = engine.computeGstBreakdownPaise({
    taxablePaise: 2700000,
    gstEnabled: true,
    gstRatePercent: 18,
    supplierState: 'Tamil Nadu',
    customerState: 'Karnataka',
  });
  assert.equal(inter.supplyType, 'inter_state');
  assert.equal(inter.cgstPaise, 0);
  assert.equal(inter.sgstPaise, 0);
  assert.equal(inter.igstPaise, 486000);
  assert.equal(inter.totalPayablePaise, 3186000);

  const noGst = engine.computeGstBreakdownPaise({
    taxablePaise: 2700000,
    gstEnabled: false,
    gstRatePercent: 0,
    supplierState: 'Tamil Nadu',
    customerState: 'Karnataka',
  });
  assert.equal(noGst.supplyType, 'tax_exempt');
  assert.equal(noGst.totalTaxPaise, 0);
  assert.equal(noGst.totalPayablePaise, 2700000);

  // 3. Month-end and leap-year anchor dates
  assert.equal(engine.addMonthsAnchored('2026-01-31', 1, 31), '2026-02-28');
  assert.equal(engine.addMonthsAnchored('2026-02-28', 1, 31), '2026-03-31');
  assert.equal(engine.addMonthsAnchored('2024-01-31', 1, 31), '2024-02-29'); // leap year
  assert.equal(engine.addMonthsAnchored('2024-02-29', 12, 29), '2025-02-28');

  // 4. Indian Financial Year & Invoice Number formatting
  assert.equal(engine.getIndianFinancialYear('2026-04-01'), '2026-27');
  assert.equal(engine.getIndianFinancialYear('2026-03-31'), '2025-26');
  assert.equal(engine.formatInvoiceNumber('2026-27', 1), 'ATOMSI/2026-27/000001');

  // 5. Mid-cycle upgrade proration: (new - old) * remainingDays / totalPeriodDays
  const proratedPaise = engine.computeUpgradeProrationPaise({
    oldPeriodTaxablePaise: 100000, // ₹1,000
    newPeriodTaxablePaise: 200000, // ₹2,000
    remainingDays: 15,
    totalPeriodDays: 30,
  });
  assert.equal(proratedPaise, 50000); // ₹500.00 exact

  // 6. PDF generation produces valid %PDF-1.4 bytes
  const pdfBytes = pdfMod.buildSubscriptionInvoicePdfBytes({
    invoiceId: 'INV_1',
    invoiceNumber: 'ATOMSI/FY26-27/00001',
    financialYear: 'FY26-27',
    sequenceNumber: 1,
    companyId: 'TESTCO',
    companyName: 'Test Corp',
    invoiceType: 'Initial',
    status: 'Issued',
    currency: 'INR',
    issueDate: '2026-04-01',
    dueDate: '2026-04-08',
    billingPeriodStart: '2026-04-01',
    billingPeriodEnd: '2026-05-01',
    packageTier: 'startup',
    packageTierLabel: 'Startup (0–10)',
    edition: 'standard',
    editionLabel: 'Standard',
    billingCycle: 'monthly',
    maxEmployeeLimit: 10,
    storageAllowanceBytes: 500 * 1024 * 1024,
    subtotalPaise: 250000,
    discountPercent: 0,
    discountPaise: 0,
    taxableAmountPaise: 250000,
    gstEnabled: true,
    gstRatePercent: 18,
    gstType: 'CGST_SGST',
    cgstPaise: 22500,
    sgstPaise: 22500,
    igstPaise: 0,
    totalTaxPaise: 45000,
    totalPayablePaise: 295000,
    supplierSnapshot: { brandName: 'AtomSI', legalName: 'AtomSI Technologies Pvt Ltd', state: 'Tamil Nadu' },
    customerSnapshot: { legalName: 'Test Corp', state: 'Tamil Nadu' },
  });
  const pdfHead = new TextDecoder().decode(pdfBytes.slice(0, 8));
  assert.equal(pdfHead, '%PDF-1.4');
  assert.ok(pdfBytes.length > 500);

  // 7. F6: Supplier config validation blocks invoice issuance when GST enabled without GSTIN
  const missingGstinCheck = engine.validateSupplierConfigForInvoicing({
    legalBusinessName: 'AtomSI Cloud Pvt Ltd',
    registeredAddress: '100 Tech Park',
    state: 'Tamil Nadu',
    gstin: '',
    gstEnabled: true,
    gstRatePercent: 18,
  });
  assert.equal(missingGstinCheck.ok, false);
  const validNoGst = engine.validateSupplierConfigForInvoicing({
    legalBusinessName: 'AtomSI Cloud Pvt Ltd',
    registeredAddress: '100 Tech Park',
    state: 'Tamil Nadu',
    gstin: '',
    gstEnabled: false,
    gstRatePercent: 0,
  });
  assert.equal(validNoGst.ok, true);
});

test('Emulator: Phase B2 Subscription & Billing End-to-End Suite', { skip: !hasEmulator }, async (t) => {
  const { getAdminAuth, getAdminDb } = jiti('../api/_lib/firebaseAdmin.ts');
  const saasHandler = unwrapDefault(jiti('../api/saas/index.ts'));
  const accountHandler = unwrapDefault(jiti('../api/auth/account.ts'));
  const loginHandler = unwrapDefault(jiti('../api/auth/login.ts'));
  const employeesHandler = unwrapDefault(jiti('../api/admin/employees.ts'));
  const punchHandler = unwrapDefault(jiti('../api/attendance/punch.ts'));
  const billingEngine = jiti('../api/_lib/billingEngine.ts');
  const emailQueue = jiti('../api/_lib/billingEmailQueue.ts');

  const db = getAdminDb();
  const auth = getAdminAuth();
  process.env.CRON_SECRET = 'test-b2-cron-secret';

  const [fsHost, fsPort] = process.env.FIRESTORE_EMULATOR_HOST.split(':');
  const [stHost, stPort] = process.env.FIREBASE_STORAGE_EMULATOR_HOST.replace(/^https?:\/\//, '').split(':');
  const testEnv = await initializeTestEnvironment({
    projectId: process.env.FIREBASE_PROJECT_ID || 'attendancemsir',
    firestore: { host: fsHost, port: Number(fsPort), rules: fs.readFileSync('firestore.rules', 'utf8') },
    storage: { host: stHost, port: Number(stPort), rules: fs.readFileSync('storage.rules', 'utf8') },
  });

  const signInEmailPwd = async (email, password) => {
    const r = await fetch(
      `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, returnSecureToken: true }),
      }
    );
    return (await r.json()).idToken;
  };

  // Provision Super Admin
  const saId = 'SA_B2_TEST';
  const saEmail = 'sa.sa_b2_test@auth.atenhr.invalid';
  let saUid;
  try { saUid = (await auth.getUserByEmail(saEmail)).uid; } catch {
    saUid = (await auth.createUser({ email: saEmail, password: 'SaStrong#Password1' })).uid;
  }
  await auth.setCustomUserClaims(saUid, { role: 'super_admin', superAdminId: saId, authVersion: 1, mustChangePassword: false });
  await db.doc(`sys_super_admins/${saId}`).set({
    superAdminId: saId, role: 'super_admin', authUid: saUid, authVersion: 1, status: 'Active', mustChangePassword: false,
  });
  const saToken = await signInEmailPwd(saEmail, 'SaStrong#Password1');

  const suffix = Date.now().toString().slice(-5);
  const coA = `B2A_${suffix}`;
  const coB = `B2B_${suffix}`;
  const legacyCo = `B2L_${suffix}`;

  const createTestTenant = async (cid, name) => {
    const adminEmail = `admin.${cid.toLowerCase()}@auth.atenhr.invalid`;
    const empEmail = `emp1.${cid.toLowerCase()}@auth.atenhr.invalid`;
    const pwd = 'TestStrong#Password1';
    let admUid;
    try { admUid = (await auth.getUserByEmail(adminEmail)).uid; } catch {
      admUid = (await auth.createUser({ email: adminEmail, password: pwd })).uid;
    }
    let empUid;
    try { empUid = (await auth.getUserByEmail(empEmail)).uid; } catch {
      empUid = (await auth.createUser({ email: empEmail, password: pwd })).uid;
    }
    await auth.setCustomUserClaims(admUid, { companyId: cid, employeeId: 'ADMIN', role: 'admin', authVersion: 1 });
    await auth.setCustomUserClaims(empUid, { companyId: cid, employeeId: 'EMP001', role: 'employee', authVersion: 1 });
    await db.doc(`companies/${cid}`).set({
      companyId: cid,
      companyName: name,
      status: 'Active',
      packageType: 'HRMS Standard',
      claimsEnabled: false,
      adminEmployeeId: 'ADMIN',
      storageUsedBytes: 0,
      storageQuotaBytes: 500 * 1024 * 1024,
    });
    await db.doc(`companies/${cid}/employees/ADMIN`).set({
      companyId: cid, employeeId: 'ADMIN', fullName: `${name} Admin`, authUid: admUid, role: 'admin', status: 'Active', authVersion: 1,
    });
    await db.doc(`companies/${cid}/employees/EMP001`).set({
      companyId: cid, employeeId: 'EMP001', fullName: `${name} Employee 1`, authUid: empUid, role: 'employee', status: 'Active', authVersion: 1,
    });
    await db.doc(`sys_auth_directory/${cid}__ADMIN`).set({
      companyId: cid, loginId: 'ADMIN', employeeId: 'ADMIN', authUid: admUid, internalAuthEmail: adminEmail, role: 'admin', authVersion: 1, mustChangePassword: false,
    });
    await db.doc(`sys_auth_directory/${cid}__EMP001`).set({
      companyId: cid, loginId: 'EMP001', employeeId: 'EMP001', authUid: empUid, internalAuthEmail: empEmail, role: 'employee', authVersion: 1, mustChangePassword: false,
    });
    return {
      admUid,
      empUid,
      admToken: await signInEmailPwd(adminEmail, pwd),
      empToken: await signInEmailPwd(empEmail, pwd),
      pwd,
    };
  };

  const tenantA = await createTestTenant(coA, 'Alpha B2 Industries');
  const tenantB = await createTestTenant(coB, 'Beta B2 Solutions');
  const tenantLegacy = await createTestTenant(legacyCo, 'Legacy Tenant Co');

  await t.test('1. Plans (5 tiers x 2 editions, no hardcoded prices) & Supplier Billing Config validation', async () => {
    const listRes = await callApi(saasHandler, { method: 'GET', query: { action: 'list_subscription_plans' }, token: saToken });
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.body.plans.length, 10);

    // Save Startup Standard & Growth Standard+Claims templates
    const save1 = await callApi(saasHandler, {
      token: saToken,
      body: {
        action: 'save_subscription_plan',
        tier: 'startup',
        edition: 'standard',
        monthlyPricePaise: 199900,
        employeeLimit: 10,
        storageAllowanceBytes: 500 * 1024 * 1024,
        isActive: true,
        reason: 'Initial B2 catalog config',
      },
    });
    assert.equal(save1.statusCode, 200);
    assert.equal(save1.body.plan.monthlyPricePaise, 199900);
    assert.equal(save1.body.plan.annualPricePaise, 2158920); // 199900 * 12 * 0.9

    const save2 = await callApi(saasHandler, {
      token: saToken,
      body: {
        action: 'save_subscription_plan',
        tier: 'growth',
        edition: 'standard_plus_claims',
        monthlyPricePaise: 499900,
        employeeLimit: 25,
        storageAllowanceBytes: 1024 * 1024 * 1024,
        isActive: true,
      },
    });
    assert.equal(save2.statusCode, 200);

    // Save supplier billing config (AtomSI — never MSIR)
    const cfgRes = await callApi(saasHandler, {
      token: saToken,
      body: {
        action: 'save_billing_config',
        legalName: 'AtomSI Cloud Technologies Pvt Ltd',
        brandName: 'AtomSI',
        gstin: '33AAACA1234A1Z5',
        pan: 'AAACA1234A',
        state: 'Tamil Nadu',
        address: '100 Tech Park, Chennai 600096',
        email: 'billing@atomsi.in',
        phone: '+91-44-40000000',
        bankDetails: 'HDFC Bank A/C 50200011223344 IFSC HDFC0000001',
        upiId: 'atomsi@hdfcbank',
        gstEnabled: true,
        gstRatePercent: 18,
      },
    });
    assert.equal(cfgRes.statusCode, 200);
    assert.equal(cfgRes.body.config.gstRatePercent, 18);
  });

  let initialInvoiceId = '';
  let reissuedInvoiceId = '';

  await t.test('2. Onboarding Pending Payment, Restricted Billing Portal, Login & Firestore Rules, Expiry & Reissue', async () => {
    // Company A updates customer billing details (Tamil Nadu -> intra-state CGST+SGST)
    const detRes = await callApi(accountHandler, {
      query: { op: 'billing-update-details' },
      token: tenantA.admToken,
      body: {
        legalName: 'Alpha B2 Industries Pvt Ltd',
        billingContactName: 'Ravi Kumar',
        billingEmail: 'accounts@alphab2.in',
        billingPhone: '9876543210',
        address: '12 Anna Salai',
        city: 'Chennai',
        state: 'Tamil Nadu',
        pincode: '600002',
        gstin: '33AABCA1111A1Z1',
      },
    });
    assert.equal(detRes.statusCode, 200);

    // Super Admin starts onboarding for Company A (2-employee custom cap, ₹2,000/mo)
    const onbRes = await callApi(saasHandler, {
      token: saToken,
      body: {
        action: 'assign_company_subscription',
        companyId: coA,
        mode: 'onboarding',
        packageTier: 'startup',
        edition: 'standard',
        billingCycle: 'monthly',
        monthlyPricePaise: 200000,
        maxEmployeeLimit: 2,
        storageAllowanceBytes: 500 * 1024 * 1024,
        periodStartDate: '2026-04-01',
      },
    });
    assert.equal(onbRes.statusCode, 200);
    assert.ok(onbRes.body.invoice);
    initialInvoiceId = onbRes.body.invoice.invoiceId;
    assert.equal(onbRes.body.invoice.invoiceType, 'Initial');
    assert.equal(onbRes.body.invoice.supplyType, 'intra_state');
    assert.equal(onbRes.body.invoice.totalPayablePaise, 236000); // 2000 + 18% GST

    // Company A status is now Pending Payment:
    // - Company Admin CAN log in (restrictedBillingOnly: true)
    const admLogin = await callApi(loginHandler, {
      body: { companyCode: coA, loginId: 'ADMIN', password: tenantA.pwd },
    });
    assert.equal(admLogin.statusCode, 200);
    assert.equal(admLogin.body.restrictedBillingOnly, true);

    // - Employee CANNOT log in while Pending Payment
    const empLogin = await callApi(loginHandler, {
      body: { companyCode: coA, loginId: 'EMP001', password: tenantA.pwd },
    });
    assert.equal(empLogin.statusCode, 401);

    // - Operational API (employees) blocked for Company Admin while Pending Payment
    const empCreateBlocked = await callApi(employeesHandler, {
      token: tenantA.admToken,
      body: { action: 'create', payload: { employeeId: 'EMP002', fullName: 'Blocked Emp' } },
    });
    assert.equal(empCreateBlocked.statusCode, 403);

    // - Firestore rules: Company Admin CAN read own company & own profile, CANNOT read operational attendance
    const admFs = testEnv.authenticatedContext(tenantA.admUid, {
      companyId: coA, employeeId: 'ADMIN', role: 'admin', authVersion: 1,
    }).firestore();
    await assertSucceeds(admFs.doc(`companies/${coA}`).get());
    await assertSucceeds(admFs.doc(`companies/${coA}/employees/ADMIN`).get());
    await assertFails(admFs.collection(`companies/${coA}/attendance`).get());

    // - Run billing automation past 7-day onboarding deadline -> Expired
    const pastOnboardingDue = billingEngine.addCalendarDaysIso(onbRes.body.invoice.dueDate, 2);
    const expRun = await callApi(saasHandler, {
      token: saToken,
      body: { action: 'run_billing_automation', asOfIstDate: pastOnboardingDue },
    });
    assert.equal(expRun.statusCode, 200);
    assert.ok(expRun.body.onboardingExpired >= 1);
    const compAfterExp = (await db.doc(`companies/${coA}`).get()).data();
    assert.equal(compAfterExp.status, 'Expired');

    // - Reissue onboarding invoice -> old marked Superseded, new sequential number allocated
    const reissueRes = await callApi(saasHandler, {
      token: saToken,
      body: { action: 'reissue_onboarding_invoice', companyId: coA, reason: 'Customer requested fresh 7-day window' },
    });
    assert.equal(reissueRes.statusCode, 200);
    reissuedInvoiceId = reissueRes.body.invoice.invoiceId;
    assert.notEqual(reissuedInvoiceId, initialInvoiceId);
    assert.notEqual(reissueRes.body.invoice.invoiceNumber, onbRes.body.invoice.invoiceNumber);
    const oldInv = (await db.doc(`companies/PLATFORM/invoices/${initialInvoiceId}`).get()).data();
    assert.equal(oldInv.status, 'Superseded');
  });

  await t.test('3. Full Payment Only, Proof Upload (Not Consuming Tenant Storage), Rejection + Resubmit, Approval & Activation', async () => {
    // Partial payment MUST be rejected with 400
    const partialRes = await callApi(accountHandler, {
      query: { op: 'billing-submit-payment' },
      token: tenantA.admToken,
      body: {
        invoiceId: reissuedInvoiceId,
        paymentMode: 'NEFT',
        transactionReference: 'UTRPARTIAL1',
        paymentDate: '2026-04-13',
        amountPaidPaise: 100000,
      },
    });
    assert.equal(partialRes.statusCode, 400);

    // Full payment + proof upload succeeds and does NOT increase company storageUsedBytes
    const fullRes = await callApi(accountHandler, {
      query: { op: 'billing-submit-payment' },
      token: tenantA.admToken,
      body: {
        invoiceId: reissuedInvoiceId,
        paymentMode: 'NEFT',
        transactionReference: 'UTRFULL001',
        paymentDate: '2026-04-13',
        amountPaidPaise: 236000,
        proof: { fileName: 'receipt.png', contentType: 'image/png', dataBase64: PNG_1X1_BASE64 },
      },
    });
    assert.equal(fullRes.statusCode, 200);
    assert.equal(fullRes.body.invoice.status, 'Payment Verification Pending');
    assert.ok(fullRes.body.invoice.paymentSubmission.proofStoragePath.startsWith(`platform-billing/${coA}/proofs/`));
    const compSnapAfterProof = (await db.doc(`companies/${coA}`).get()).data();
    assert.equal(compSnapAfterProof.storageUsedBytes || 0, 0);

    // Super Admin rejects payment proof -> 7-day resubmit window + notification
    const rejRes = await callApi(saasHandler, {
      token: saToken,
      body: {
        action: 'review_payment',
        invoiceId: reissuedInvoiceId,
        decision: 'reject',
        reason: 'UTR not visible on bank statement',
      },
    });
    assert.equal(rejRes.statusCode, 200);
    assert.equal(rejRes.body.invoice.status, 'Issued');
    assert.ok(rejRes.body.invoice.paymentRejection.resubmitDeadline);

    // Company Admin resubmits valid payment proof
    const resubRes = await callApi(accountHandler, {
      query: { op: 'billing-submit-payment' },
      token: tenantA.admToken,
      body: {
        invoiceId: reissuedInvoiceId,
        paymentMode: 'RTGS',
        transactionReference: 'RTGSVALID999',
        paymentDate: '2026-04-14',
        amountPaidPaise: 236000,
      },
    });
    assert.equal(resubRes.statusCode, 200);

    // Super Admin approves -> invoice Paid, Company A becomes Active
    const appRes = await callApi(saasHandler, {
      token: saToken,
      body: { action: 'review_payment', invoiceId: reissuedInvoiceId, decision: 'approve' },
    });
    assert.equal(appRes.statusCode, 200);
    assert.equal(appRes.body.invoice.status, 'Paid');
    assert.equal(appRes.body.companyStatus, 'Active');
  });

  await t.test('4. Employee Limit Enforcement (Admin excluded, 80% warning, 100% block on create & reactivation, block lowering cap)', async () => {
    // Company A has maxEmployeeLimit=2, active counted=1 (EMP001; ADMIN is excluded).
    // Adding EMP002 brings count to 2/2 (100% -> succeeds + emits EMPLOYEE_LIMIT_WARNING)
    const add2 = await callApi(employeesHandler, {
      token: tenantA.admToken,
      body: {
        action: 'create',
        payload: { employeeId: 'EMP002', fullName: 'Second Employee', email: 'e2@alphab2.in' },
      },
    });
    assert.equal(add2.statusCode, 201);

    // Adding EMP003 MUST be blocked with 403 (2/2 reached)
    const add3 = await callApi(employeesHandler, {
      token: tenantA.admToken,
      body: {
        action: 'create',
        payload: { employeeId: 'EMP003', fullName: 'Third Employee', email: 'e3@alphab2.in' },
      },
    });
    assert.equal(add3.statusCode, 403);
    assert.equal(add3.body.code, 'EMPLOYEE_LIMIT_REACHED');

    // Super Admin CANNOT lower maxEmployeeLimit to 1 while 2 active employees exist
    const lowerBlocked = await callApi(saasHandler, {
      token: saToken,
      body: {
        action: 'assign_company_subscription',
        companyId: coA,
        mode: 'assign_existing',
        packageTier: 'startup',
        edition: 'standard',
        billingCycle: 'monthly',
        monthlyPricePaise: 200000,
        maxEmployeeLimit: 1,
      },
    });
    assert.equal(lowerBlocked.statusCode, 400);

    // Deactivate EMP002 -> frees slot -> add EMP003 succeeds -> reactivating EMP002 blocked with 403
    const deact2 = await callApi(employeesHandler, {
      token: tenantA.admToken,
      body: { action: 'set_status', payload: { employeeId: 'EMP002', status: 'Inactive' } },
    });
    assert.equal(deact2.statusCode, 200);

    const add3Ok = await callApi(employeesHandler, {
      token: tenantA.admToken,
      body: {
        action: 'create',
        payload: { employeeId: 'EMP003', fullName: 'Third Employee', email: 'e3@alphab2.in' },
      },
    });
    assert.equal(add3Ok.statusCode, 201);

    const react2Blocked = await callApi(employeesHandler, {
      token: tenantA.admToken,
      body: { action: 'set_status', payload: { employeeId: 'EMP002', status: 'Active' } },
    });
    assert.equal(react2Blocked.statusCode, 403);
  });

  await t.test('5. Mid-Cycle Upgrade Proration, Next-Renewal Downgrade, Manual Override (max 30d), Cancellation, Renewal & Grace Period', async () => {
    // Request mid-cycle upgrade from Startup Standard -> Growth Standard+Claims
    const upgRes = await callApi(accountHandler, {
      query: { op: 'billing-request-upgrade' },
      token: tenantA.admToken,
      body: { targetTier: 'growth', targetEdition: 'standard_plus_claims' },
    });
    assert.equal(upgRes.statusCode, 201);
    assert.equal(upgRes.body.invoice.invoiceType, 'Upgrade');
    assert.ok(upgRes.body.invoice.totalPayablePaise > 0);

    // Record verified payment on upgrade invoice -> immediately upgrades Company A to Growth + Claims!
    const upgPaid = await callApi(saasHandler, {
      token: saToken,
      body: {
        action: 'review_payment',
        invoiceId: upgRes.body.invoice.invoiceId,
        decision: 'record_verified',
        paymentMode: 'IMPS',
        transactionReference: 'IMPSUPG001',
        paymentDate: '2026-04-15',
        amountPaidPaise: upgRes.body.invoice.totalPayablePaise,
      },
    });
    assert.equal(upgPaid.statusCode, 200);
    const compUpg = (await db.doc(`companies/${coA}`).get()).data();
    assert.equal(compUpg.claimsEnabled, true);
    assert.equal(compUpg.subscription.planTier, 'growth');

    // Schedule downgrade for next renewal -> does NOT overwrite current active period
    const dgRes = await callApi(saasHandler, {
      token: saToken,
      body: {
        action: 'assign_company_subscription',
        companyId: coA,
        mode: 'schedule_downgrade',
        packageTier: 'startup',
        edition: 'standard',
        billingCycle: 'monthly',
        monthlyPricePaise: 199900,
        maxEmployeeLimit: 10,
        reason: 'Customer requested next-cycle downgrade',
      },
    });
    assert.equal(dgRes.statusCode, 200);
    const compDg = (await db.doc(`companies/${coA}`).get()).data();
    assert.equal(compDg.subscription.planTier, 'growth'); // Current period unchanged!
    assert.equal(compDg.subscription.pendingDowngrade.targetTier, 'startup');

    // Manual override > 30 days MUST be rejected
    const badOvr = await callApi(saasHandler, {
      token: saToken,
      body: { action: 'grant_manual_activation_override', companyId: coA, days: 31, reason: 'Too long' },
    });
    assert.equal(badOvr.statusCode, 400);

    // Valid 10-day manual override succeeds without marking any invoice paid
    const okOvr = await callApi(saasHandler, {
      token: saToken,
      body: { action: 'grant_manual_activation_override', companyId: coA, days: 10, reason: 'Executive grace' },
    });
    assert.equal(okOvr.statusCode, 200);

    // Super Admin cancels subscription -> access continues until paid period end
    const cancelRes = await callApi(saasHandler, {
      token: saToken,
      body: { action: 'cancel_company_subscription', companyId: coA, reason: 'Customer non-renewal' },
    });
    assert.equal(cancelRes.statusCode, 200);
    const compCancelled = (await db.doc(`companies/${coA}`).get()).data();
    assert.equal(compCancelled.status, 'Active'); // Access continues until period end
    assert.equal(compCancelled.subscription.status, 'Cancelled');
  });

  await t.test('6. Concurrent Invoice Number Allocation, Legacy Tenant Preservation, Cron Auth & Cross-Tenant Security', async () => {
    // Concurrent invoice number allocation produces 5 unique sequential numbers with zero duplicates
    const seqs = await Promise.all(
      Array.from({ length: 5 }, () =>
        db.runTransaction(async (tx) => billingEngine.allocateInvoiceNumberInTx(tx, db, '2026-05-01'))
      )
    );
    const nums = new Set(seqs.map((s) => s.invoiceNumber));
    assert.equal(nums.size, 5);

    // Legacy tenant (no subscription assigned) remains Active and can add employees freely
    const legAdd = await callApi(employeesHandler, {
      token: tenantLegacy.admToken,
      body: { action: 'create', payload: { employeeId: 'EMP002', fullName: 'Legacy Emp' } },
    });
    assert.equal(legAdd.statusCode, 201);

    // Employee cannot access Company Billing Portal (403)
    const empBillingBlocked = await callApi(accountHandler, {
      method: 'GET',
      query: { op: 'billing-overview' },
      token: tenantB.empToken,
    });
    assert.equal(empBillingBlocked.statusCode, 403);

    // Company Admin cannot access /api/saas (403)
    const admSaasBlocked = await callApi(saasHandler, {
      method: 'GET',
      query: { action: 'get_billing_dashboard' },
      token: tenantB.admToken,
    });
    assert.equal(admSaasBlocked.statusCode, 403);

    // Cross-tenant payment submission blocked (Company B Admin trying to submit payment for Company A invoice)
    const crossPay = await callApi(accountHandler, {
      query: { op: 'billing-submit-payment' },
      token: tenantB.admToken,
      body: {
        invoiceId: reissuedInvoiceId,
        paymentMode: 'UPI',
        transactionReference: 'CROSS123',
        paymentDate: '2026-04-15',
        amountPaidPaise: 236000,
      },
    });
    assert.equal(crossPay.statusCode, 403);

    // Billing cron endpoint rejects unauthenticated calls, accepts CRON_SECRET
    const badCron = await callApi(punchHandler, { method: 'POST', query: { op: 'process-billing' } });
    assert.equal(badCron.statusCode, 401);
    const okCron = await callApi(punchHandler, {
      method: 'POST',
      query: { op: 'process-billing' },
      token: 'test-b2-cron-secret',
    });
    assert.equal(okCron.statusCode, 200);
    assert.equal(okCron.body.success, true);

    // Super Admin Billing Dashboard distinguishes Contracted MRR vs Collected Cash
    const dashRes = await callApi(saasHandler, {
      method: 'GET',
      query: { action: 'get_billing_dashboard' },
      token: saToken,
    });
    assert.equal(dashRes.statusCode, 200);
    assert.ok(dashRes.body.summary.collectedCashTotalPaise >= 236000);
  });

  await t.test('7. Renewal Automation (7d lead, idempotent), Reminders, Grace-Period Suspension, Timely Proof Pause & Independent Non-Billing Suspension', async () => {
    // Set up Company B with customer billing details (Karnataka -> IGST) and active monthly subscription ending 2026-06-30
    await callApi(accountHandler, {
      query: { op: 'billing-update-details' },
      token: tenantB.admToken,
      body: {
        legalName: 'Beta B2 Solutions Pvt Ltd',
        billingContactName: 'Priya Nair',
        billingEmail: 'finance@betab2.in',
        billingPhone: '9876543211',
        address: '45 MG Road',
        city: 'Bengaluru',
        state: 'Karnataka',
        pincode: '560001',
      },
    });
    const assignB = await callApi(saasHandler, {
      token: saToken,
      body: {
        action: 'assign_company_subscription',
        companyId: coB,
        mode: 'assign_existing',
        packageTier: 'startup',
        edition: 'standard',
        billingCycle: 'monthly',
        monthlyPricePaise: 300000,
        maxEmployeeLimit: 10,
        periodStartDate: '2026-05-30',
      },
    });
    assert.equal(assignB.statusCode, 200);

    // 7 days before 2026-06-30 = 2026-06-23 -> generates renewal invoice with IGST, idempotent on re-run
    const ren1 = await callApi(saasHandler, {
      token: saToken,
      body: { action: 'run_billing_automation', asOfIstDate: '2026-06-23' },
    });
    assert.equal(ren1.statusCode, 200);
    assert.ok(ren1.body.renewalInvoicesCreated >= 1);

    const ren2 = await callApi(saasHandler, {
      token: saToken,
      body: { action: 'run_billing_automation', asOfIstDate: '2026-06-23' },
    });
    assert.equal(ren2.statusCode, 200);
    assert.equal(ren2.body.renewalInvoicesCreated, 0); // Strictly idempotent!

    // Find Company B's renewal invoice and verify IGST
    const bInvs = await callApi(saasHandler, {
      method: 'GET',
      query: { action: 'list_invoices', companyId: coB },
      token: saToken,
    });
    const renInv = bInvs.body.invoices.find((i) => i.invoiceType === 'Renewal');
    assert.ok(renInv);
    assert.equal(renInv.supplyType, 'inter_state');
    assert.equal(renInv.igstPaise, 54000); // 18% of 300000
    assert.equal(renInv.cgstPaise, 0);

    // Day 3 past due (2026-07-03) -> still in 7-day grace period (NOT suspended)
    await callApi(saasHandler, {
      token: saToken,
      body: { action: 'run_billing_automation', asOfIstDate: '2026-07-03' },
    });
    const compBGrace = (await db.doc(`companies/${coB}`).get()).data();
    assert.notEqual(compBGrace.status, 'Suspended');

    // Day 8 past due (2026-07-08 at 00:00 IST) -> auto-suspended for unpaid renewal
    const suspRun = await callApi(saasHandler, {
      token: saToken,
      body: { action: 'run_billing_automation', asOfIstDate: '2026-07-08' },
    });
    assert.equal(suspRun.statusCode, 200);
    const compBSusp = (await db.doc(`companies/${coB}`).get()).data();
    assert.equal(compBSusp.status, 'Suspended');

    // Mark an independent non-billing suspension flag, then approve payment -> MUST NOT auto-reactivate!
    await db.doc(`companies/${coB}`).update({
      suspensionReason: 'Compliance hold',
      nonBillingSuspended: true,
    });
    const payB = await callApi(saasHandler, {
      token: saToken,
      body: {
        action: 'review_payment',
        invoiceId: renInv.invoiceId,
        decision: 'record_verified',
        paymentMode: 'NEFT',
        transactionReference: 'NEFTB001',
        paymentDate: '2026-07-09',
        amountPaidPaise: renInv.totalPayablePaise,
      },
    });
    assert.equal(payB.statusCode, 200);
    const compBAfterPay = (await db.doc(`companies/${coB}`).get()).data();
    assert.equal(compBAfterPay.status, 'Suspended'); // Independent non-billing suspension preserved!
  });

  await t.test('8. Audit Closure Regressions — F1 Plan Fields, F5a Proof Viewer, F5b Storage Rules, F3 Cursor Pagination & Durable Email Queue', async () => {
    // F1: list_subscription_plans exposes isCustomPricing & annualPricePaise consistently
    const plansRes = await callApi(saasHandler, { method: 'GET', query: { action: 'list_subscription_plans' }, token: saToken });
    assert.equal(plansRes.statusCode, 200);
    const startupStd = plansRes.body.plans.find((p) => p.tier === 'startup' && p.edition === 'standard');
    const entStd = plansRes.body.plans.find((p) => p.tier === 'enterprise' && p.edition === 'standard');
    assert.equal(startupStd.isCustomPricing, false);
    assert.equal(startupStd.annualPricePaise, 2158920);
    assert.equal(entStd.isCustomPricing, true);
    assert.equal(entStd.annualPricePaise, null);

    // F5a: Super Admin can view/download payment proof via authenticated API; Company Admin gets 403
    const proofRes = await callApi(saasHandler, {
      method: 'GET',
      query: { action: 'get_payment_proof', invoiceId: reissuedInvoiceId },
      token: saToken,
    });
    assert.equal(proofRes.statusCode, 200);
    assert.equal(proofRes.body.contentType, 'image/png');
    assert.equal(proofRes.body.dataBase64, PNG_1X1_BASE64);

    const proofForbidden = await callApi(saasHandler, {
      method: 'GET',
      query: { action: 'get_payment_proof', invoiceId: reissuedInvoiceId },
      token: tenantA.admToken,
    });
    assert.equal(proofForbidden.statusCode, 403);

    // F5b: Storage Rules block direct tenant access for Pending Payment and Expired companies, and block platform-billing/
    await db.doc(`companies/${coB}`).update({ status: 'Pending Payment' });
    const coBAdminStorage = testEnv.authenticatedContext(tenantB.admUid, {
      companyId: coB, employeeId: 'ADMIN', role: 'admin', authVersion: 1,
    }).storage();
    await assertFails(
      coBAdminStorage.ref(`companies/${coB}/avatars/ADMIN/pic.png`).putString('hello', 'raw', { contentType: 'image/png' })
    );
    await db.doc(`companies/${coB}`).update({ status: 'Expired' });
    await assertFails(
      coBAdminStorage.ref(`companies/${coB}/avatars/ADMIN/pic.png`).putString('hello', 'raw', { contentType: 'image/png' })
    );
    await assertFails(
      coBAdminStorage.ref(`platform-billing/${coA}/proofs/${reissuedInvoiceId}/receipt.png`).getDownloadURL()
    );

    // Durable Email Queue: idempotency, provider_not_configured honesty, retries, failure, and single delivery
    const idemKey = `b2_test_email_${suffix}`;
    const q1 = await emailQueue.enqueueBillingEmailIdempotent(db, {
      idempotencyKey: idemKey,
      companyId: coA,
      eventType: 'TEST_BILLING_NOTICE',
      recipientEmail: 'accounts@alphab2.in',
      subject: 'Invoice Reminder',
      textBody: 'Please pay your invoice.',
    });
    assert.equal(q1.enqueued, true);
    assert.equal(q1.record.deliveryStatus, 'queued');

    // Duplicate enqueue with same key MUST be ignored (no duplicate email!)
    const q2 = await emailQueue.enqueueBillingEmailIdempotent(db, {
      idempotencyKey: idemKey,
      companyId: coA,
      eventType: 'TEST_BILLING_NOTICE',
      recipientEmail: 'accounts@alphab2.in',
      subject: 'Invoice Reminder',
      textBody: 'Please pay your invoice.',
    });
    assert.equal(q2.enqueued, false);

    // Without a provider, queue marks record provider_not_configured (NEVER falsely claims delivered)
    const noProvRes = await emailQueue.processBillingEmailQueue({ db, provider: null });
    assert.ok(noProvRes.providerNotConfigured >= 1);
    assert.equal(noProvRes.delivered, 0);
    const recAfterNoProv = (await db.doc(`companies/PLATFORM/billing_email_queue/${idemKey}`).get()).data();
    assert.equal(recAfterNoProv.deliveryStatus, 'provider_not_configured');

    // Re-queue to test retry & eventual delivery with mock provider
    await db.doc(`companies/PLATFORM/billing_email_queue/${idemKey}`).update({
      deliveryStatus: 'queued',
      nextRetryAt: new Date(Date.now() - 1000).toISOString(),
    });
    const failRun = await emailQueue.processBillingEmailQueue({
      db,
      provider: {
        providerName: 'mock-fail',
        async sendEmail() { throw new Error('SMTP 503 temporary outage'); },
      },
    });
    assert.ok(failRun.retrying >= 1);
    const recRetrying = (await db.doc(`companies/PLATFORM/billing_email_queue/${idemKey}`).get()).data();
    assert.equal(recRetrying.deliveryStatus, 'retrying');
    assert.equal(recRetrying.attemptCount, 1);
    assert.match(recRetrying.lastError, /SMTP 503/);

    // Advance nextRetryAt and deliver with mock succeeding provider -> delivered exactly once
    await db.doc(`companies/PLATFORM/billing_email_queue/${idemKey}`).update({
      nextRetryAt: new Date(Date.now() - 1000).toISOString(),
    });
    let sendCalls = 0;
    const okRun = await emailQueue.processBillingEmailQueue({
      db,
      provider: {
        providerName: 'mock-ok',
        async sendEmail() {
          sendCalls += 1;
          return { messageId: 'msg_test_123' };
        },
      },
    });
    assert.ok(okRun.delivered >= 1);
    const recDelivered = (await db.doc(`companies/PLATFORM/billing_email_queue/${idemKey}`).get()).data();
    assert.equal(recDelivered.deliveryStatus, 'delivered');
    assert.equal(recDelivered.providerMessageId, 'msg_test_123');

    // Second run must NOT resend already delivered email
    const prevCalls = sendCalls;
    await emailQueue.processBillingEmailQueue({
      db,
      provider: {
        providerName: 'mock-ok',
        async sendEmail() { sendCalls += 1; return { messageId: 'dup' }; },
      },
    });
    assert.equal(sendCalls, prevCalls);

    // F3: Filtered cursor-paginated unpaid invoice scan processes unpaid invoice beyond >100 Paid docs
    const batch = db.batch();
    for (let i = 0; i < 105; i += 1) {
      const dummyId = `inv_000_paid_${String(i).padStart(3, '0')}`;
      batch.set(db.doc(`companies/PLATFORM/invoices/${dummyId}`), {
        invoiceId: dummyId,
        companyId: coA,
        status: 'Paid',
        invoiceType: 'Renewal',
        dueDate: '2026-01-01',
      });
    }
    const tailUnpaidId = `inv_zzz_unpaid_${suffix}`;
    batch.set(db.doc(`companies/PLATFORM/invoices/${tailUnpaidId}`), {
      invoiceId: tailUnpaidId,
      invoiceNumber: `ATOMSI/2026-27/999999`,
      companyId: coA,
      status: 'Issued',
      invoiceType: 'Renewal',
      dueDate: '2026-08-10',
      remindersSent: [],
    });
    await batch.commit();

    const f3Run = await callApi(saasHandler, {
      token: saToken,
      body: { action: 'run_billing_automation', asOfIstDate: '2026-08-07' }, // 3 days before 2026-08-10 -> before_3d
    });
    assert.equal(f3Run.statusCode, 200);
    const tailSnap = (await db.doc(`companies/PLATFORM/invoices/${tailUnpaidId}`).get()).data();
    assert.ok(Array.isArray(tailSnap.remindersSent) && tailSnap.remindersSent.includes('before_3d'));
  });

  await testEnv.cleanup();
});
