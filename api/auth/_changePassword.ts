import type { VercelRequest, VercelResponse } from '@vercel/node';
import { FieldValue } from 'firebase-admin/firestore';
import {
  appendAuditLogInTx,
  authDirectoryDocId,
  getAdminAuth,
  getAdminDb,
  getClientIp,
  requireSuperAdminCaller,
  requireVerifiedCaller,
  sendJson,
  verifyPasswordWithFirebaseAuth,
  withEmployeeAuthLock,
} from '../_lib/firebaseAdmin.js';

const WEAK_PASSWORDS = new Set(['msirindia1', 'msirindiaakk', '12345678', 'password', 'password123', 'admin123']);

async function handleSuperAdminChangePassword(req: VercelRequest, res: VercelResponse) {
  let saCaller;
  try {
    saCaller = await requireSuperAdminCaller(req);
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 401, { error: err?.message || 'Unauthorized' });
  }

  const { currentPassword, newPassword } = (req.body || {}) as {
    currentPassword?: string;
    newPassword?: string;
  };
  if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
    return sendJson(res, 400, { error: 'Current password and new password are required.' });
  }
  if (newPassword.length < 8 || WEAK_PASSWORDS.has(newPassword.toLowerCase())) {
    return sendJson(res, 400, {
      error: 'New password must be at least 8 characters and cannot be a common default password.',
    });
  }
  if (currentPassword === newPassword) {
    return sendJson(res, 400, { error: 'New password must differ from current password.' });
  }

  const db = getAdminDb();
  const auth = getAdminAuth();
  const saRef = db.doc(`sys_super_admins/${saCaller.superAdminId}`);
  const saDoc = saCaller.superAdminDoc;
  if (!saDoc.internalAuthEmail) {
    return sendJson(res, 404, { error: 'Super Admin authentication record not found.' });
  }

  const check = await verifyPasswordWithFirebaseAuth(saDoc.internalAuthEmail, currentPassword);
  if (!check.valid || check.uid !== saCaller.uid) {
    return sendJson(res, 401, { error: 'Current password is incorrect.' });
  }

  const nowIso = new Date().toISOString();
  const prevVersion = Number(saDoc.authVersion || 1);
  const nextVersion = prevVersion + 1;
  const prevMustChange = Boolean(saDoc.mustChangePassword || saDoc.forcePasswordChange);

  await db.runTransaction(async (tx) => {
    tx.update(saRef, {
      mustChangePassword: false,
      forcePasswordChange: false,
      authVersion: nextVersion,
      updatedAt: nowIso,
    });
    appendAuditLogInTx(tx, db, {
      companyId: 'PLATFORM',
      actorEmployeeId: saCaller.superAdminId,
      actorRole: 'super_admin',
      action: 'SUPER_ADMIN_PASSWORD_CHANGED',
      targetType: 'auth',
      targetId: saCaller.superAdminId,
      ipAddress: getClientIp(req),
      before: { authVersion: prevVersion, mustChangePassword: prevMustChange },
      after: { authVersion: nextVersion, mustChangePassword: false },
    });
  });

  const nextClaims = {
    role: 'super_admin',
    superAdminId: saCaller.superAdminId,
    authVersion: nextVersion,
    mustChangePassword: false,
  };
  await auth.revokeRefreshTokens(saCaller.uid);
  await auth.updateUser(saCaller.uid, { password: newPassword });
  await auth.setCustomUserClaims(saCaller.uid, nextClaims);
  const customToken = await auth.createCustomToken(saCaller.uid, nextClaims);
  return sendJson(res, 200, { success: true, customToken });
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }

  // Route Super Admin tokens strictly to Super Admin password rotation
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    try {
      const decoded = await getAdminAuth().verifyIdToken(authHeader.slice('Bearer '.length).trim(), true);
      if (decoded?.role === 'super_admin') {
        return handleSuperAdminChangePassword(req, res);
      }
    } catch {
      // Fall through to standard requireVerifiedCaller error handling
    }
  }

  let caller;
  try {
    caller = await requireVerifiedCaller(req);
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 401, { error: err?.message || 'Unauthorized' });
  }

  const { currentPassword, newPassword } = (req.body || {}) as {
    currentPassword?: string;
    newPassword?: string;
  };

  if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
    return sendJson(res, 400, { error: 'Current password and new password are required.' });
  }

  if (newPassword.length < 8 || WEAK_PASSWORDS.has(newPassword.toLowerCase())) {
    return sendJson(res, 400, {
      error: 'New password must be at least 8 characters and cannot be a common default password.',
    });
  }

  if (currentPassword === newPassword) {
    return sendJson(res, 400, { error: 'New password must differ from current password.' });
  }

  const db = getAdminDb();
  const auth = getAdminAuth();
  const clientIp = getClientIp(req);
  const mapRef = db.doc(`sys_auth_directory/${authDirectoryDocId(caller.companyId, caller.employeeId)}`);
  const empRef = db.doc(`companies/${caller.companyId}/employees/${caller.employeeId}`);

  try {
    return await withEmployeeAuthLock(db, caller.companyId, caller.employeeId, 'change-password', async () => {
      const preMapSnap = await mapRef.get();
      const preMap = preMapSnap.data();
      if (!preMapSnap.exists || !preMap?.internalAuthEmail) {
        return sendJson(res, 404, { error: 'Authentication directory record not found.' });
      }

      const check = await verifyPasswordWithFirebaseAuth(preMap.internalAuthEmail, currentPassword);
      if (!check.valid || check.uid !== caller.uid) {
        return sendJson(res, 401, { error: 'Current password is incorrect.' });
      }

      // Commit atomic Firestore transition first so authVersion & flags never drift behind Auth
      let txResult: {
        prevVersion: number;
        nextVersion: number;
        prevMustChange: boolean;
        prevForceChange: boolean;
        prevUpdatedAt: any;
      };

      const nowIso = new Date().toISOString();
      try {
        txResult = await db.runTransaction(async (tx) => {
          const [mapSnap, empSnap] = await Promise.all([tx.get(mapRef), tx.get(empRef)]);
          if (!mapSnap.exists || !empSnap.exists) {
            const err: any = new Error('Employee authentication record not found.');
            err.statusCode = 404;
            throw err;
          }
          const mapData = mapSnap.data()!;
          const empData = empSnap.data()!;
          if (empData.status === 'Inactive' || empData.authUid !== caller.uid) {
            const err: any = new Error('Account is inactive or credential mismatch.');
            err.statusCode = 403;
            throw err;
          }

          const prevVersion = Number(mapData.authVersion || empData.authVersion || 1);
          const nextVersion = prevVersion + 1;
          const prevMustChange = Boolean(mapData.mustChangePassword || empData.mustChangePassword);
          const prevForceChange = Boolean(mapData.forcePasswordChange || empData.forcePasswordChange);

          tx.update(mapRef, {
            mustChangePassword: false,
            forcePasswordChange: false,
            authVersion: nextVersion,
            passwordUpdatedAt: FieldValue.serverTimestamp(),
          });
          tx.update(empRef, {
            mustChangePassword: false,
            forcePasswordChange: false,
            authVersion: nextVersion,
            updatedAt: nowIso,
          });

          appendAuditLogInTx(tx, db, {
            companyId: caller.companyId,
            actorEmployeeId: caller.employeeId,
            actorRole: caller.role,
            action: 'PASSWORD_CHANGED',
            targetType: 'auth',
            targetId: caller.employeeId,
            ipAddress: clientIp,
            before: {
              authVersion: prevVersion,
              mustChangePassword: prevMustChange,
              forcePasswordChange: prevForceChange,
            },
            after: {
              authVersion: nextVersion,
              mustChangePassword: false,
              forcePasswordChange: false,
            },
            details: {
              passwordRotated: true,
            },
          });

          return {
            prevVersion,
            nextVersion,
            prevMustChange,
            prevForceChange,
            prevUpdatedAt: empData.updatedAt || null,
          };
        });
      } catch (err: any) {
        return sendJson(res, err?.statusCode || 500, {
          error: err?.message || 'Unable to prepare password change.',
        });
      }

      const nextClaims = {
        companyId: caller.companyId,
        employeeId: caller.employeeId,
        role: caller.role,
        authVersion: txResult.nextVersion,
      };
      const prevClaims = {
        companyId: caller.companyId,
        employeeId: caller.employeeId,
        role: caller.role,
        authVersion: txResult.prevVersion,
      };

      const rollbackFirestoreChange = async (reason: string) => {
        await db
          .runTransaction(async (tx) => {
            tx.update(mapRef, {
              mustChangePassword: txResult.prevMustChange,
              forcePasswordChange: txResult.prevForceChange,
              authVersion: txResult.prevVersion,
            });
            tx.update(empRef, {
              mustChangePassword: txResult.prevMustChange,
              forcePasswordChange: txResult.prevForceChange,
              authVersion: txResult.prevVersion,
              updatedAt: txResult.prevUpdatedAt || nowIso,
            });
            appendAuditLogInTx(tx, db, {
              companyId: caller.companyId,
              actorEmployeeId: caller.employeeId,
              actorRole: caller.role,
              action: 'PASSWORD_CHANGE_ROLLED_BACK',
              targetType: 'auth',
              targetId: caller.employeeId,
              ipAddress: clientIp,
              before: { authVersion: txResult.nextVersion },
              after: {
                authVersion: txResult.prevVersion,
                mustChangePassword: txResult.prevMustChange,
                forcePasswordChange: txResult.prevForceChange,
              },
              details: { reason },
            });
          })
          .catch((rbErr) => {
            console.error('Firestore rollback failed in change-password:', rbErr);
          });
      };

      // Stage 2: Revoke existing refresh tokens BEFORE mutating password so password stays untouched if revoke fails
      try {
        await auth.revokeRefreshTokens(caller.uid);
      } catch (revErr: any) {
        await rollbackFirestoreChange(revErr?.message || 'Session revocation failed before password update');
        return sendJson(res, 500, {
          error: 'Unable to revoke existing sessions before password change. No credential changes were committed.',
        });
      }

      let passwordUpdatedInAuth = false;
      let claimsUpdatedInAuth = false;
      try {
        await auth.updateUser(caller.uid, { password: newPassword });
        passwordUpdatedInAuth = true;
        await auth.setCustomUserClaims(caller.uid, nextClaims);
        claimsUpdatedInAuth = true;

        const customToken = await auth.createCustomToken(caller.uid, nextClaims);
        return sendJson(res, 200, { success: true, customToken });
      } catch (err: any) {
        // Compensating rollback: restore Auth claims/password if touched and revert Firestore flags/authVersion
        if (claimsUpdatedInAuth) {
          await auth.setCustomUserClaims(caller.uid, prevClaims).catch((cErr) => {
            console.error('Rollback claims failed in change-password:', cErr);
          });
        }
        if (passwordUpdatedInAuth) {
          await auth.updateUser(caller.uid, { password: currentPassword }).catch((pErr) => {
            console.error('Rollback password failed in change-password:', pErr);
          });
        }
        await rollbackFirestoreChange(err?.message || 'Auth password mutation failed');

        return sendJson(res, 500, {
          error: 'Unable to complete password change. No credential changes were committed.',
        });
      }
    });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Unable to complete password change.',
    });
  }
}
