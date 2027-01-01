import type { VercelRequest, VercelResponse } from '@vercel/node';
import { FieldPath, FieldValue } from 'firebase-admin/firestore';
import {
  dispatchNotificationSafely,
  resolveCompanyAdminRecipients,
  resolveSuperAdminRecipients,
} from '../_lib/notificationService';
import {
  appendAuditLogInTx,
  authDirectoryDocId,
  generateStrongTempPassword,
  getAdminAuth,
  getAdminDb,
  getClientIp,
  normalizeCompanyCode,
  normalizeLoginId,
  sendJson,
  SuperAdminCaller,
  withEmployeeAuthLock,
} from '../_lib/firebaseAdmin.js';
import {
  CompanyBrandingMetadata,
  deleteCompanyLogoObject,
  uploadCompanyLogoObject,
  ValidatedLogoPayload,
  validateAndDecodeLogoPayload,
} from './_branding.js';
import { buildCompanyStorageSummary } from './_storage.js';

const COMPANY_ID_REGEX = /^[A-Z0-9_-]{2,24}$/;
const ADMIN_ID_REGEX = /^[A-Z0-9_-]{2,24}$/;
const VALID_PACKAGES = new Set(['HRMS Standard', 'HRMS + Claims']);

export async function listCompanies(
  req: VercelRequest,
  res: VercelResponse,
  _caller: SuperAdminCaller
): Promise<void> {
  const db = getAdminDb();
  const q = (req.query || {}) as Record<string, any>;
  const rawLimit = Number(q.limit);
  const pageSize = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, Math.floor(rawLimit)) : 50;
  const cursor = String(q.cursor || '').trim();

  let query = db.collection('companies').orderBy(FieldPath.documentId()).limit(pageSize);
  if (cursor) {
    query = db.collection('companies').orderBy(FieldPath.documentId()).startAfter(cursor).limit(pageSize);
  }

  const snap = await query.get();
  const companies = snap.docs.map((d) => {
    const data = d.data() || {};
    return {
      companyId: d.id,
      companyName: data.companyName || data.name || d.id,
      status:
        data.status === 'Suspended' ||
        data.status === 'Pending Payment' ||
        data.status === 'Expired'
          ? data.status
          : 'Active',
      packageType: data.packageType === 'HRMS + Claims' ? 'HRMS + Claims' : 'HRMS Standard',
      claimsEnabled: Boolean(data.claimsEnabled),
      adminEmployeeId: data.adminEmployeeId || 'ADMIN',
      branding: data.branding || null,
      subscription: data.subscription || null,
      billingDetails: data.billingDetails || null,
      ...buildCompanyStorageSummary(data),
      createdAt: data.createdAt || null,
      updatedAt: data.updatedAt || null,
    };
  });

  const hasMore = snap.docs.length === pageSize;
  const nextCursor = hasMore ? snap.docs[snap.docs.length - 1].id : null;

  return sendJson(res, 200, {
    success: true,
    companies,
    hasMore,
    nextCursor,
  });
}

export async function createCompany(
  req: VercelRequest,
  res: VercelResponse,
  caller: SuperAdminCaller
): Promise<void> {
  const body = (req.body || {}) as Record<string, any>;
  const companyId = normalizeCompanyCode(body.companyId || '');
  const companyName = String(body.companyName || '').trim().slice(0, 120);
  const packageType = VALID_PACKAGES.has(String(body.packageType || '').trim())
    ? String(body.packageType).trim()
    : 'HRMS Standard';
  const claimsEnabled = packageType === 'HRMS + Claims';
  const adminEmployeeId = normalizeLoginId(body.adminEmployeeId || 'ADMIN');
  const adminName = String(body.adminName || `${companyName || companyId} Admin`).trim().slice(0, 120);
  const adminEmail = String(body.adminEmail || '').trim().slice(0, 160);
  const timezone = String(body.timezone || 'Asia/Kolkata').trim() || 'Asia/Kolkata';

  if (!COMPANY_ID_REGEX.test(companyId) || companyId === 'PLATFORM' || companyId === 'SUPERADMIN') {
    return sendJson(res, 400, {
      error: 'Invalid companyId. Use 2-24 uppercase alphanumeric, underscore, or hyphen characters (reserved IDs disallowed).',
    });
  }
  if (!companyName) {
    return sendJson(res, 400, { error: 'companyName is required.' });
  }
  if (!ADMIN_ID_REGEX.test(adminEmployeeId)) {
    return sendJson(res, 400, { error: 'Invalid adminEmployeeId.' });
  }

  let validatedLogo: ValidatedLogoPayload | null = null;
  if (body.logo !== undefined && body.logo !== null) {
    const decodedLogo = validateAndDecodeLogoPayload(body.logo);
    if (!decodedLogo.ok) {
      return sendJson(res, 400, { error: decodedLogo.error });
    }
    validatedLogo = decodedLogo.value;
  }

  const db = getAdminDb();
  const auth = getAdminAuth();
  const companyRef = db.doc(`companies/${companyId}`);
  const settingsRef = db.doc(`companies/${companyId}/settings/attendance`);
  const adminEmpRef = db.doc(`companies/${companyId}/employees/${adminEmployeeId}`);
  const authDirRef = db.doc(`sys_auth_directory/${authDirectoryDocId(companyId, adminEmployeeId)}`);

  // Pre-Auth idempotency / duplicate check
  const [preCompSnap, preDirSnap] = await Promise.all([companyRef.get(), authDirRef.get()]);
  if (preCompSnap.exists || preDirSnap.exists) {
    return sendJson(res, 409, {
      error: `Company "${companyId}" already exists.`,
    });
  }

  const internalAuthEmail = `${adminEmployeeId.toLowerCase()}.${companyId.toLowerCase()}@auth.atenhr.invalid`;
  const tempPassword = generateStrongTempPassword(12);
  const nowIso = new Date().toISOString();
  const clientIp = getClientIp(req);

  let createdUid: string | null = null;
  let uploadedLogoPath: string | null = null;
  let brandingMetadata: CompanyBrandingMetadata | null = null;
  try {
    const userRecord = await auth.createUser({
      email: internalAuthEmail,
      password: tempPassword,
      displayName: adminName,
    });
    createdUid = userRecord.uid;

    await auth.setCustomUserClaims(createdUid, {
      companyId,
      employeeId: adminEmployeeId,
      role: 'admin',
      authVersion: 1,
    });

    if (validatedLogo) {
      uploadedLogoPath = await uploadCompanyLogoObject(companyId, 1, validatedLogo);
      brandingMetadata = {
        logoPath: uploadedLogoPath,
        logoVersion: 1,
        logoContentType: validatedLogo.contentType,
        logoSizeBytes: validatedLogo.sizeBytes,
        logoUpdatedAt: nowIso,
        logoUpdatedBy: caller.superAdminId,
      };
    }

    await db.runTransaction(async (tx) => {
      const [cSnap, dSnap] = await Promise.all([tx.get(companyRef), tx.get(authDirRef)]);
      if (cSnap.exists || dSnap.exists) {
        const err: any = new Error(`Company "${companyId}" already exists.`);
        err.statusCode = 409;
        throw err;
      }

      tx.set(companyRef, {
        companyId,
        companyName,
        status: 'Active',
        packageType,
        claimsEnabled,
        adminEmployeeId,
        storageUsedBytes: brandingMetadata ? brandingMetadata.logoSizeBytes : 0,
        storageReservedBytes: 0,
        storageFileCount: brandingMetadata ? 1 : 0,
        storageCategoryBytes: {
          branding: brandingMetadata ? brandingMetadata.logoSizeBytes : 0,
          claims: 0,
          avatars: 0,
          leaves: 0,
        },
        ...(brandingMetadata ? { branding: brandingMetadata } : {}),
        createdBy: caller.superAdminId,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const explicitShiftStart = typeof body.shiftStart === 'string' && /^([01]\d|2[0-3]):([0-5]\d)$/.test(body.shiftStart.trim())
        ? body.shiftStart.trim()
        : undefined;
      const explicitShiftEnd = typeof body.shiftEnd === 'string' && /^([01]\d|2[0-3]):([0-5]\d)$/.test(body.shiftEnd.trim())
        ? body.shiftEnd.trim()
        : undefined;

      tx.set(settingsRef, {
        companyId,
        ...(explicitShiftStart ? { shiftStart: explicitShiftStart } : {}),
        ...(explicitShiftEnd ? { shiftEnd: explicitShiftEnd } : {}),
        gracePeriodMinutes: 10,
        absenceProcessingDelayMinutes: 30,
        attendanceGoLiveDate: nowIso.slice(0, 10),
        attendanceCycleStartDay: 1,
        timezone,
        weeklyOffDays: [0, 6],
        holidays: [],
        updatedAt: nowIso,
      });

      tx.set(adminEmpRef, {
        companyId,
        employeeId: adminEmployeeId,
        fullName: adminName,
        email: adminEmail,
        role: 'admin',
        department: 'Administration',
        designation: 'Company Admin',
        status: 'Active',
        geofenceEnabled: false,
        authUid: createdUid,
        authVersion: 1,
        mustChangePassword: true,
        forcePasswordChange: true,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      tx.set(authDirRef, {
        companyId,
        employeeId: adminEmployeeId,
        loginId: adminEmployeeId,
        authUid: createdUid,
        authVersion: 1,
        internalAuthEmail,
        mustChangePassword: true,
        forcePasswordChange: true,
        createdAt: FieldValue.serverTimestamp(),
      });

      appendAuditLogInTx(tx, db, {
        companyId: 'PLATFORM',
        actorEmployeeId: caller.superAdminId,
        actorRole: 'super_admin',
        action: 'SAAS_COMPANY_CREATED',
        targetType: 'company',
        targetId: companyId,
        ipAddress: clientIp,
        after: {
          companyId,
          companyName,
          status: 'Active',
          packageType,
          claimsEnabled,
          adminEmployeeId,
          branding: brandingMetadata,
        },
      });
    });

    const superAdmins = await resolveSuperAdminRecipients(db);
    await dispatchNotificationSafely(
      {
        eventType: 'SAAS_COMPANY_CREATED',
        companyId: 'PLATFORM',
        scope: 'platform',
        category: 'system',
        title: 'New Company Registered',
        message: `${companyName} (${companyId}) has been provisioned on the platform.`,
        entityType: 'company',
        entityId: companyId,
        actionUrl: '/super-admin-dashboard?tab=companies',
        idempotencyKey: `company_created:${companyId}`,
      },
      superAdmins,
      { db, excludeUid: caller.uid }
    );

    return sendJson(res, 201, {
      success: true,
      company: {
        companyId,
        companyName,
        status: 'Active',
        packageType,
        claimsEnabled,
        adminEmployeeId,
        branding: brandingMetadata,
        createdAt: nowIso,
      },
      adminProvisioning: {
        companyCode: companyId,
        employeeId: adminEmployeeId,
        tempPassword,
        mustChangePassword: true,
      },
    });
  } catch (err: any) {
    if (uploadedLogoPath) {
      await deleteCompanyLogoObject(companyId, uploadedLogoPath);
    }
    if (createdUid) {
      await auth.deleteUser(createdUid).catch(() => {});
    }
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Unable to create company.',
    });
  }
}

export async function setCompanyStatus(
  req: VercelRequest,
  res: VercelResponse,
  caller: SuperAdminCaller,
  targetStatus: 'Active' | 'Suspended'
): Promise<void> {
  const body = (req.body || {}) as Record<string, any>;
  const companyId = normalizeCompanyCode(body.companyId || '');
  const reason = String(body.reason || '').trim().slice(0, 300);

  if (!COMPANY_ID_REGEX.test(companyId)) {
    return sendJson(res, 400, { error: 'Valid companyId is required.' });
  }
  if (targetStatus === 'Suspended' && !reason) {
    return sendJson(res, 400, { error: 'A suspension reason is required.' });
  }

  const db = getAdminDb();
  const companyRef = db.doc(`companies/${companyId}`);
  const nowIso = new Date().toISOString();
  const clientIp = getClientIp(req);

  try {
    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(companyRef);
      if (!snap.exists) {
        const err: any = new Error(`Company "${companyId}" not found.`);
        err.statusCode = 404;
        throw err;
      }
      const prev = snap.data() || {};
      const prevStatus = String(prev.status || 'Active');

      tx.update(companyRef, {
        status: targetStatus,
        ...(targetStatus === 'Suspended'
          ? { suspendedAt: nowIso, suspendedBy: caller.superAdminId, suspensionReason: reason }
          : { reactivatedAt: nowIso, reactivatedBy: caller.superAdminId }),
        updatedAt: nowIso,
      });

      appendAuditLogInTx(tx, db, {
        companyId: 'PLATFORM',
        actorEmployeeId: caller.superAdminId,
        actorRole: 'super_admin',
        action: targetStatus === 'Suspended' ? 'SAAS_COMPANY_SUSPENDED' : 'SAAS_COMPANY_ACTIVATED',
        targetType: 'company',
        targetId: companyId,
        ipAddress: clientIp,
        before: { status: prevStatus },
        after: { status: targetStatus, reason: reason || null },
      });

      return {
        companyId,
        companyName: prev.companyName || prev.name || companyId,
        status: targetStatus,
        previousStatus: prevStatus,
      };
    });

    const [superAdmins, companyAdmins] = await Promise.all([
      resolveSuperAdminRecipients(db),
      resolveCompanyAdminRecipients(db, companyId),
    ]);
    const isSuspended = targetStatus === 'Suspended';
    await Promise.all([
      dispatchNotificationSafely(
        {
          eventType: isSuspended ? 'SAAS_COMPANY_SUSPENDED' : 'SAAS_COMPANY_ACTIVATED',
          companyId: 'PLATFORM',
          scope: 'platform',
          category: 'system',
          title: isSuspended ? 'Company Suspended' : 'Company Reactivated',
          message: `${result.companyName} (${companyId}) status changed to ${targetStatus}.`,
          entityType: 'company',
          entityId: companyId,
          actionUrl: '/super-admin-dashboard?tab=companies',
          idempotencyKey: `company_status_sa:${companyId}:${targetStatus}:${new Date().toISOString().slice(0, 16)}`,
          priority: isSuspended ? 'important' : 'normal',
        },
        superAdmins,
        { db, excludeUid: caller.uid }
      ),
      dispatchNotificationSafely(
        {
          eventType: isSuspended ? 'COMPANY_SUSPENDED' : 'COMPANY_REACTIVATED',
          companyId,
          category: 'system',
          title: isSuspended ? 'Workspace Suspended' : 'Workspace Reactivated',
          message: isSuspended
            ? 'Your company workspace has been suspended by the platform administrator.'
            : 'Your company workspace has been reactivated and normal access is restored.',
          entityType: 'company',
          entityId: companyId,
          actionUrl: '/admin-dashboard',
          idempotencyKey: `company_status_admin:${companyId}:${targetStatus}:${new Date().toISOString().slice(0, 16)}`,
          priority: isSuspended ? 'important' : 'normal',
        },
        companyAdmins,
        { db }
      ),
    ]);

    return sendJson(res, 200, { success: true, company: result });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || `Unable to update company status to ${targetStatus}.`,
    });
  }
}

export async function resetCompanyAdminPassword(
  req: VercelRequest,
  res: VercelResponse,
  caller: SuperAdminCaller
): Promise<void> {
  const body = (req.body || {}) as Record<string, any>;
  const companyId = normalizeCompanyCode(body.companyId || '');
  const adminEmployeeId = normalizeLoginId(body.adminEmployeeId || 'ADMIN');

  if (!COMPANY_ID_REGEX.test(companyId) || !ADMIN_ID_REGEX.test(adminEmployeeId)) {
    return sendJson(res, 400, { error: 'Valid companyId and adminEmployeeId are required.' });
  }

  const db = getAdminDb();
  const auth = getAdminAuth();
  const empRef = db.doc(`companies/${companyId}/employees/${adminEmployeeId}`);
  const mapRef = db.doc(`sys_auth_directory/${authDirectoryDocId(companyId, adminEmployeeId)}`);
  const nowIso = new Date().toISOString();
  const tempPassword = generateStrongTempPassword(12);
  const clientIp = getClientIp(req);

  try {
    const txRes = await withEmployeeAuthLock(
      db,
      companyId,
      adminEmployeeId,
      'saas_reset_admin_password',
      async () => {
        const innerRes = await db.runTransaction(async (tx) => {
          const [compSnap, empSnap, mapSnap] = await Promise.all([
            tx.get(db.doc(`companies/${companyId}`)),
            tx.get(empRef),
            tx.get(mapRef),
          ]);
          if (!compSnap.exists || !empSnap.exists || !mapSnap.exists) {
            const err: any = new Error('Company or Company Admin record not found.');
            err.statusCode = 404;
            throw err;
          }
          const empData = empSnap.data() || {};
          if (empData.role !== 'admin' || !empData.authUid) {
            const err: any = new Error('Target user is not a valid Company Admin.');
            err.statusCode = 400;
            throw err;
          }
          const prevVersion = Number(empData.authVersion || 1);
          const nextVersion = prevVersion + 1;

          tx.update(empRef, {
            mustChangePassword: true,
            forcePasswordChange: true,
            authVersion: nextVersion,
            updatedAt: nowIso,
          });
          tx.update(mapRef, {
            mustChangePassword: true,
            forcePasswordChange: true,
            authVersion: nextVersion,
          });
          appendAuditLogInTx(tx, db, {
            companyId: 'PLATFORM',
            actorEmployeeId: caller.superAdminId,
            actorRole: 'super_admin',
            action: 'SAAS_COMPANY_ADMIN_PASSWORD_RESET',
            targetType: 'employee',
            targetId: `${companyId}__${adminEmployeeId}`,
            ipAddress: clientIp,
            before: { authVersion: prevVersion },
            after: { authVersion: nextVersion, mustChangePassword: true },
          });

          return {
            authUid: empData.authUid as string,
            prevVersion,
            nextVersion,
            prevMustChange: Boolean(empData.mustChangePassword),
            prevForceChange: Boolean(empData.forcePasswordChange),
          };
        });

        try {
          await auth.revokeRefreshTokens(innerRes.authUid);
          await auth.updateUser(innerRes.authUid, { password: tempPassword });
          await auth.setCustomUserClaims(innerRes.authUid, {
            companyId,
            employeeId: adminEmployeeId,
            role: 'admin',
            authVersion: innerRes.nextVersion,
          });
        } catch (authErr: any) {
          await db
            .runTransaction(async (tx) => {
              tx.update(empRef, {
                mustChangePassword: innerRes.prevMustChange,
                forcePasswordChange: innerRes.prevForceChange,
                authVersion: innerRes.prevVersion,
              });
              tx.update(mapRef, {
                mustChangePassword: innerRes.prevMustChange,
                forcePasswordChange: innerRes.prevForceChange,
                authVersion: innerRes.prevVersion,
              });
            })
            .catch(() => {});
          throw authErr;
        }

        return innerRes;
      }
    );

    return sendJson(res, 200, {
      success: true,
      companyId,
      adminEmployeeId,
      tempPassword,
      mustChangePassword: true,
    });
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 500, {
      error: err?.message || 'Unable to reset Company Admin password.',
    });
  }
}
