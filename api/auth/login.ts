import type { VercelRequest, VercelResponse } from '@vercel/node';
import { FieldValue } from 'firebase-admin/firestore';
import {
  appendAuditLogInTx,
  authDirectoryDocId,
  getAdminAuth,
  getAdminDb,
  getClientIp,
  normalizeCompanyCode,
  normalizeLoginId,
  sendJson,
  sha256,
  verifyPasswordWithFirebaseAuth,
} from '../_lib/firebaseAdmin.js';

const IP_WINDOW_MS = 15 * 60 * 1000;
const IP_MAX_FAILURES = 20;
const ACCT_SOFT_LIMIT = 5;
const ACCT_COOLDOWN_MS = 5 * 60 * 1000;
const ACCT_HARD_LIMIT = 10;
const ACCT_HARD_COOLDOWN_MS = 15 * 60 * 1000;
const ACCT_FAILURE_WINDOW_MS = 30 * 60 * 1000;
const BASE_RESPONSE_MS = 180;

const delayUntil = async (startMs: number) => {
  const elapsed = Date.now() - startMs;
  if (elapsed < BASE_RESPONSE_MS) {
    await new Promise((r) => setTimeout(r, BASE_RESPONSE_MS - elapsed));
  }
};

const BRANDING_WINDOW_MS = 60 * 1000;
const BRANDING_MAX_REQUESTS = 60;
const BRANDING_COMPANY_REGEX = /^[A-Z0-9_-]{2,24}$/;

async function handlePublicBrandingLookup(req: VercelRequest, res: VercelResponse) {
  let db;
  try {
    db = getAdminDb();
  } catch (err: any) {
    return sendJson(res, 503, { error: err?.message || 'Branding service unavailable.' });
  }

  const clientIp = getClientIp(req);
  const rateRef = db.doc(`sys_rate_limits/brand_${sha256(clientIp)}`);
  const now = Date.now();

  try {
    const allowed = await db.runTransaction(async (tx) => {
      const snap = await tx.get(rateRef);
      const data = snap.data();
      const withinWindow = data && now - Number(data.windowStartMs || 0) < BRANDING_WINDOW_MS;
      const count = withinWindow ? Number(data?.count || 0) + 1 : 1;
      const windowStartMs = withinWindow ? Number(data?.windowStartMs || now) : now;
      if (count > BRANDING_MAX_REQUESTS) {
        return false;
      }
      tx.set(rateRef, {
        count,
        windowStartMs,
        updatedAt: FieldValue.serverTimestamp(),
      });
      return true;
    });

    if (!allowed) {
      return sendJson(res, 429, { error: 'Too many branding requests. Please try again shortly.' });
    }
  } catch {
    // Allow lookup to proceed if rate-limit counter transiently fails
  }

  const rawCode = String(req.query?.companyCode || req.query?.c || '');
  const companyCode = normalizeCompanyCode(rawCode);
  if (
    !companyCode ||
    !BRANDING_COMPANY_REGEX.test(companyCode) ||
    companyCode === 'PLATFORM' ||
    companyCode === 'SUPERADMIN'
  ) {
    return sendJson(res, 200, { found: false, branding: null });
  }

  try {
    const snap = await db.doc(`companies/${companyCode}`).get();
    if (!snap.exists) {
      return sendJson(res, 200, { found: false, branding: null });
    }
    const data = snap.data() || {};
    const brandingData = data.branding && typeof data.branding === 'object' ? data.branding : null;
    const logoPath =
      brandingData &&
      typeof brandingData.logoPath === 'string' &&
      brandingData.logoPath.startsWith(`company-branding/${snap.id}/`)
        ? brandingData.logoPath
        : null;
    const logoVersion = logoPath && Number.isFinite(Number(brandingData?.logoVersion))
      ? Number(brandingData.logoVersion)
      : 0;

    return sendJson(res, 200, {
      found: true,
      branding: {
        companyId: snap.id,
        displayName: String(data.companyName || data.name || snap.id),
        logoPath,
        logoVersion,
      },
    });
  } catch (err: any) {
    return sendJson(res, 500, { error: err?.message || 'Unable to load company branding.' });
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const op = String(req.query?.op || req.query?.action || '').trim();
  if (req.method === 'GET' && op === 'branding') {
    return handlePublicBrandingLookup(req, res);
  }

  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }

  const startMs = Date.now();
  const { companyCode, loginId, password } = (req.body || {}) as {
    companyCode?: string;
    loginId?: string;
    password?: string;
  };

  const normalizedCompany = normalizeCompanyCode(companyCode || '');
  const normalizedLogin = normalizeLoginId(loginId || '');
  const pwd = typeof password === 'string' ? password : '';

  if (!normalizedCompany || !normalizedLogin || !pwd) {
    await delayUntil(startMs);
    return sendJson(res, 401, { error: 'Invalid credentials or inactive account.' });
  }

  let db;
  let auth;
  try {
    db = getAdminDb();
    auth = getAdminAuth();
  } catch (err: any) {
    return sendJson(res, 503, { error: err?.message || 'Authentication service unavailable.' });
  }

  const clientIp = getClientIp(req);
  const ipKey = `ip_${sha256(clientIp)}`;
  const acctKey = `acct_${sha256(`${normalizedCompany}__${normalizedLogin}`)}`;
  const ipRef = db.doc(`sys_rate_limits/${ipKey}`);
  const acctRef = db.doc(`sys_rate_limits/${acctKey}`);
  const now = Date.now();

  try {
    // 1. Check durable IP & account rate limits before credential verification
    const [ipSnap, acctSnap] = await Promise.all([ipRef.get(), acctRef.get()]);

    const ipData = ipSnap.data();
    if (ipData && now - (ipData.windowStartMs || 0) < IP_WINDOW_MS && (ipData.failures || 0) >= IP_MAX_FAILURES) {
      return sendJson(res, 429, { error: 'Too many authentication attempts. Please try again later.' });
    }

    const acctData = acctSnap.data();
    if (acctData && (acctData.lockedUntilMs || 0) > now) {
      return sendJson(res, 429, { error: 'Too many failed sign-in attempts. Please wait before retrying.' });
    }

    const recordFailure = async (companyForLog?: string, empIdForLog?: string, actorRoleForLog?: string) => {
      await db.runTransaction(async (tx) => {
        const txNow = Date.now();
        const [curIpSnap, curAcctSnap] = await Promise.all([tx.get(ipRef), tx.get(acctRef)]);
        const curIp = curIpSnap.data();
        const curAcct = curAcctSnap.data();

        const ipWithinWindow = curIp && txNow - (curIp.windowStartMs || 0) < IP_WINDOW_MS;
        const prevIpFailures = ipWithinWindow ? Number(curIp?.failures || 0) : 0;
        const nextIpFailures = prevIpFailures + 1;
        const nextIpWindow = ipWithinWindow ? Number(curIp?.windowStartMs || txNow) : txNow;

        const prevLockedUntilMs = Number(curAcct?.lockedUntilMs || 0);
        const acctWithinWindow =
          curAcct &&
          (prevLockedUntilMs > txNow ||
            txNow - Number(curAcct.windowStartMs || txNow) < ACCT_FAILURE_WINDOW_MS);
        const prevAcctFailures = acctWithinWindow ? Number(curAcct?.failures || 0) : 0;
        const nextAcctFailures = prevAcctFailures + 1;
        const nextAcctWindow = acctWithinWindow ? Number(curAcct?.windowStartMs || txNow) : txNow;

        let computedLockUntilMs = 0;
        if (nextAcctFailures >= ACCT_HARD_LIMIT) {
          computedLockUntilMs = txNow + ACCT_HARD_COOLDOWN_MS;
        } else if (nextAcctFailures >= ACCT_SOFT_LIMIT) {
          computedLockUntilMs = txNow + ACCT_COOLDOWN_MS;
        }
        const lockedUntilMs = Math.max(prevLockedUntilMs, computedLockUntilMs);

        tx.set(ipRef, {
          failures: nextIpFailures,
          windowStartMs: nextIpWindow,
          updatedAt: FieldValue.serverTimestamp(),
        });
        tx.set(acctRef, {
          failures: nextAcctFailures,
          windowStartMs: nextAcctWindow,
          lockedUntilMs,
          updatedAt: FieldValue.serverTimestamp(),
        });

        if (companyForLog && empIdForLog) {
          appendAuditLogInTx(tx, db, {
            companyId: companyForLog,
            actorEmployeeId: empIdForLog,
            actorRole: actorRoleForLog || 'unknown',
            action: lockedUntilMs > txNow ? 'LOGIN_LOCKOUT_TRIGGERED' : 'LOGIN_FAILED',
            targetType: 'auth',
            targetId: empIdForLog,
            ipAddress: clientIp,
            before: {
              failures: prevAcctFailures,
              lockedUntilMs: prevLockedUntilMs,
            },
            after: {
              failures: nextAcctFailures,
              lockedUntilMs,
              status: lockedUntilMs > txNow ? 'locked' : 'failed',
            },
            details: {
              failureCount: nextAcctFailures,
              ipFailures: nextIpFailures,
            },
          });
        }
      });
    };

    // 2. Platform Super Admin login (companyCode === 'PLATFORM' or 'SUPERADMIN')
    if (normalizedCompany === 'PLATFORM' || normalizedCompany === 'SUPERADMIN') {
      const saRef = db.doc(`sys_super_admins/${normalizedLogin}`);
      const saSnap = await saRef.get();
      const saData = saSnap.data();

      if (!saSnap.exists || !saData || saData.status !== 'Active' || saData.role !== 'super_admin' || !saData.internalAuthEmail) {
        await recordFailure('PLATFORM', normalizedLogin, 'super_admin');
        await delayUntil(startMs);
        return sendJson(res, 401, { error: 'Invalid credentials or inactive account.' });
      }

      let saUserRecord;
      try {
        saUserRecord = await auth.getUser(saData.authUid);
      } catch {
        await recordFailure('PLATFORM', normalizedLogin, 'super_admin');
        await delayUntil(startMs);
        return sendJson(res, 401, { error: 'Invalid credentials or inactive account.' });
      }

      if (saUserRecord.disabled) {
        await recordFailure('PLATFORM', normalizedLogin, 'super_admin');
        await delayUntil(startMs);
        return sendJson(res, 401, { error: 'Invalid credentials or inactive account.' });
      }

      const pwdCheck = await verifyPasswordWithFirebaseAuth(saData.internalAuthEmail, pwd);
      if (!pwdCheck.valid || pwdCheck.uid !== saData.authUid) {
        await recordFailure('PLATFORM', normalizedLogin, 'super_admin');
        await delayUntil(startMs);
        return sendJson(res, 401, { error: 'Invalid credentials or inactive account.' });
      }

      const mustRotateSa = Boolean(saData.mustChangePassword || saData.forcePasswordChange);
      const expectedSaClaims = {
        role: 'super_admin',
        superAdminId: normalizedLogin,
        authVersion: Number(saData.authVersion || 1),
        mustChangePassword: mustRotateSa,
      };
      const existingSaClaims = saUserRecord.customClaims || {};
      if (
        existingSaClaims.role !== expectedSaClaims.role ||
        existingSaClaims.superAdminId !== expectedSaClaims.superAdminId ||
        existingSaClaims.authVersion !== expectedSaClaims.authVersion ||
        Boolean(existingSaClaims.mustChangePassword) !== expectedSaClaims.mustChangePassword
      ) {
        await auth.setCustomUserClaims(saUserRecord.uid, expectedSaClaims);
      }

      await db.runTransaction(async (tx) => {
        const txNow = Date.now();
        const [curIpSnap, curAcctSnap] = await Promise.all([tx.get(ipRef), tx.get(acctRef)]);
        const curIp = curIpSnap.data();
        const curAcct = curAcctSnap.data();

        if (curIp && txNow - (curIp.windowStartMs || 0) < IP_WINDOW_MS && (curIp.failures || 0) >= IP_MAX_FAILURES) {
          const err: any = new Error('Too many authentication attempts. Please try again later.');
          err.statusCode = 429;
          throw err;
        }
        if (curAcct && (curAcct.lockedUntilMs || 0) > txNow) {
          const err: any = new Error('Too many failed sign-in attempts. Please wait before retrying.');
          err.statusCode = 429;
          throw err;
        }
        if (curAcctSnap.exists) {
          tx.delete(acctRef);
        }
        appendAuditLogInTx(tx, db, {
          companyId: 'PLATFORM',
          actorEmployeeId: normalizedLogin,
          actorRole: 'super_admin',
          action: 'SUPER_ADMIN_LOGIN_SUCCESS',
          targetType: 'auth',
          targetId: normalizedLogin,
          ipAddress: clientIp,
          after: { mustChangePassword: mustRotateSa },
        });
      });

      const customToken = await auth.createCustomToken(saUserRecord.uid, expectedSaClaims);
      return sendJson(res, 200, {
        customToken,
        mustChangePassword: mustRotateSa,
        forcePasswordChange: mustRotateSa,
      });
    }

    // 3. Look up company & server-only sys_auth_directory mapping
    const authMapId = authDirectoryDocId(normalizedCompany, normalizedLogin);
    const [companySnap, authMapSnap] = await Promise.all([
      db.doc(`companies/${normalizedCompany}`).get(),
      db.doc(`sys_auth_directory/${authMapId}`).get(),
    ]);

    const compStatus = companySnap.exists ? String(companySnap.data()?.status || 'Active') : '';
    if (!companySnap.exists || compStatus === 'Suspended' || !authMapSnap.exists) {
      await recordFailure();
      await delayUntil(startMs);
      return sendJson(res, 401, { error: 'Invalid credentials or inactive account.' });
    }

    const authMap = authMapSnap.data()!;
    const employeeId = authMap.employeeId as string;
    const empSnap = await db.doc(`companies/${normalizedCompany}/employees/${employeeId}`).get();
    const empData = empSnap.data();

    if (!empSnap.exists || !empData || empData.status === 'Inactive') {
      await recordFailure(normalizedCompany, employeeId, String(empData?.role || 'unknown'));
      await delayUntil(startMs);
      return sendJson(res, 401, { error: 'Invalid credentials or inactive account.' });
    }

    // Phase B2: Pending Payment / Expired onboarding companies allow ONLY Company Admin into the restricted Billing Portal
    if ((compStatus === 'Pending Payment' || compStatus === 'Expired') && empData.role !== 'admin') {
      await recordFailure(normalizedCompany, employeeId, String(empData?.role || 'unknown'));
      await delayUntil(startMs);
      return sendJson(res, 401, { error: 'Company account is pending activation. Contact your Company Administrator.' });
    }

    let userRecord;
    try {
      userRecord = await auth.getUser(authMap.authUid);
    } catch {
      await recordFailure(normalizedCompany, employeeId, String(empData.role || 'unknown'));
      await delayUntil(startMs);
      return sendJson(res, 401, { error: 'Invalid credentials or inactive account.' });
    }

    if (userRecord.disabled) {
      await recordFailure(normalizedCompany, employeeId, String(empData.role || 'unknown'));
      await delayUntil(startMs);
      return sendJson(res, 401, { error: 'Invalid credentials or inactive account.' });
    }

    // 3. Verify password strictly server-side using opaque internalAuthEmail
    const pwdCheck = await verifyPasswordWithFirebaseAuth(authMap.internalAuthEmail, pwd);
    if (!pwdCheck.valid || pwdCheck.uid !== authMap.authUid) {
      await recordFailure(normalizedCompany, employeeId, String(empData.role || 'unknown'));
      await delayUntil(startMs);
      return sendJson(res, 401, { error: 'Invalid credentials or inactive account.' });
    }

    // 4. Sync immutable Custom Claims if needed & mint short-lived Firebase Custom Token
    const canonicalRole = empData.role === 'admin' ? 'admin' : empData.role === 'manager' ? 'manager' : 'employee';
    const expectedClaims = {
      companyId: normalizedCompany,
      employeeId,
      role: canonicalRole,
      authVersion: Number(authMap.authVersion || 1),
    };

    const existingClaims = userRecord.customClaims || {};
    if (
      existingClaims.companyId !== expectedClaims.companyId ||
      existingClaims.employeeId !== expectedClaims.employeeId ||
      existingClaims.role !== expectedClaims.role ||
      existingClaims.authVersion !== expectedClaims.authVersion
    ) {
      await auth.setCustomUserClaims(userRecord.uid, expectedClaims);
    }

    const mustRotate = Boolean(
      authMap.mustChangePassword || authMap.forcePasswordChange || empData.mustChangePassword || empData.forcePasswordChange
    );

    // 5. Atomically check against concurrent lockout, clear account failure counter & write login audit event
    await db.runTransaction(async (tx) => {
      const txNow = Date.now();
      const [curIpSnap, curAcctSnap] = await Promise.all([tx.get(ipRef), tx.get(acctRef)]);
      const curIp = curIpSnap.data();
      const curAcct = curAcctSnap.data();

      if (curIp && txNow - (curIp.windowStartMs || 0) < IP_WINDOW_MS && (curIp.failures || 0) >= IP_MAX_FAILURES) {
        const err: any = new Error('Too many authentication attempts. Please try again later.');
        err.statusCode = 429;
        throw err;
      }
      if (curAcct && (curAcct.lockedUntilMs || 0) > txNow) {
        const err: any = new Error('Too many failed sign-in attempts. Please wait before retrying.');
        err.statusCode = 429;
        throw err;
      }

      const prevFailures = Number(curAcct?.failures || 0);
      const prevLockedUntilMs = Number(curAcct?.lockedUntilMs || 0);
      if (curAcctSnap.exists) {
        tx.delete(acctRef);
      }

      appendAuditLogInTx(tx, db, {
        companyId: normalizedCompany,
        actorEmployeeId: employeeId,
        actorRole: canonicalRole,
        action: 'LOGIN_SUCCESS',
        targetType: 'auth',
        targetId: employeeId,
        ipAddress: clientIp,
        before: {
          failures: prevFailures,
          lockedUntilMs: prevLockedUntilMs,
        },
        after: {
          failures: 0,
          lockedUntilMs: 0,
          mustChangePassword: mustRotate,
        },
        details: {
          clearedPreviousFailures: prevFailures,
          mustChangePassword: mustRotate,
        },
      });
    });

    const customToken = await auth.createCustomToken(userRecord.uid, expectedClaims);

    const companyStatusFinal = String(companySnap.exists ? companySnap.data()?.status || 'Active' : 'Active');
    const restrictedBillingOnly =
      canonicalRole === 'admin' && (companyStatusFinal === 'Pending Payment' || companyStatusFinal === 'Expired');

    return sendJson(res, 200, {
      customToken,
      mustChangePassword: mustRotate,
      forcePasswordChange: mustRotate,
      companyStatus: companyStatusFinal,
      restrictedBillingOnly,
    });
  } catch (err: any) {
    if (err?.statusCode === 429) {
      return sendJson(res, 429, { error: err.message });
    }
    console.error('Auth login error:', {
      companyCode: normalizedCompany,
      loginId: normalizedLogin,
      ipAddress: clientIp,
      message: err?.message || 'Unknown error',
    });
    return sendJson(res, 500, { error: 'Unable to complete authentication.' });
  }
}
