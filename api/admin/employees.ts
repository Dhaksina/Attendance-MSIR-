import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { FieldPath, FieldValue } from 'firebase-admin/firestore';
import { handleShiftAssignmentsRequest } from './_shiftAssignments.js';
import { buildInitialLeaveBalanceInTx } from './_leaveFoundation.js';
import {
  dispatchNotificationSafely,
  resolveCompanyAdminRecipients,
} from '../_lib/notificationService';
import {
  appendAuditLogInTx,
  authDirectoryDocId,
  generateStrongTempPassword,
  getAdminAuth,
  getAdminDb,
  getClientIp,
  getIstNowParts,
  isValidIsoDate,
  normalizeOptionalEmployeeId,
  requireVerifiedCaller,
  sendJson,
  writeCompanyAuditLog,
  withEmployeeAuthLock,
} from '../_lib/firebaseAdmin.js';
import {
  MAX_SINGLE_MONEY_PAISE,
  MONEY_PRECISION_VERSION,
  fromPaise,
  validateDualMoneyInput,
} from '../../src/utils/moneyEngine.js';
import {
  computeEmployeeUsage,
  countActiveSubscriptionEmployees,
  isCountedSubscriptionEmployee,
} from '../_lib/billingEngine.js';

const EMP_ID_REGEX = /^[A-Z0-9_-]{2,24}$/;
const VALID_STATUSES = new Set(['Active', 'On Probation', 'Inactive']);

export interface ManagerDirectoryRef {
  employeeId: string;
  fullName: string;
  designation?: string;
  status?: string;
}

const UNASSIGNED_MANAGER_TOKENS = new Set(['', 'EXECUTIVE MANAGEMENT', 'UNASSIGNED', 'NONE', 'N/A', '-']);

function normalizePersonName(raw: string): string {
  return (raw || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export function resolveManagerReference(
  rawRef: string | null | undefined,
  managers: ManagerDirectoryRef[],
  selfEmployeeId?: string
): { resolvedId: string | null; displayName: string; error?: string } {
  const trimmed = (rawRef || '').trim();
  const upper = trimmed.toUpperCase();
  if (UNASSIGNED_MANAGER_TOKENS.has(upper)) {
    return { resolvedId: null, displayName: 'Executive Management' };
  }

  const activeManagers = managers.filter((m) => m.status !== 'Inactive');

  // 1. Direct Employee ID match (case-insensitive)
  const idMatch = activeManagers.find((m) => m.employeeId.toUpperCase() === upper);
  if (idMatch) {
    if (selfEmployeeId && idMatch.employeeId.toUpperCase() === selfEmployeeId.toUpperCase()) {
      return { resolvedId: null, displayName: 'Executive Management', error: 'Employee cannot report to themselves.' };
    }
    return {
      resolvedId: idMatch.employeeId.toUpperCase(),
      displayName: `${idMatch.fullName} (${idMatch.designation || 'Manager'})`,
    };
  }

  // 2. Match exact manager Full Name (or "Full Name (Designation)" format)
  const strippedName = trimmed.replace(/\s*\([^)]*\)\s*$/, '').trim();
  const targetName = normalizePersonName(strippedName);
  const nameMatches = activeManagers.filter((m) => normalizePersonName(m.fullName) === targetName);

  if (nameMatches.length === 1) {
    const matched = nameMatches[0];
    if (selfEmployeeId && matched.employeeId.toUpperCase() === selfEmployeeId.toUpperCase()) {
      return { resolvedId: null, displayName: 'Executive Management', error: 'Employee cannot report to themselves.' };
    }
    return {
      resolvedId: matched.employeeId.toUpperCase(),
      displayName: `${matched.fullName} (${matched.designation || 'Manager'})`,
    };
  }

  if (nameMatches.length > 1) {
    return {
      resolvedId: null,
      displayName: 'Executive Management',
      error: `Multiple active managers match name "${trimmed}". Specify Manager Employee ID (${nameMatches
        .map((m) => m.employeeId)
        .join(', ')}).`,
    };
  }

  // Check if inactive manager matched by ID or name to give an explicit reason
  const inactiveMatch = managers.find(
    (m) =>
      m.status === 'Inactive' &&
      (m.employeeId.toUpperCase() === upper || normalizePersonName(m.fullName) === targetName)
  );
  if (inactiveMatch) {
    return {
      resolvedId: null,
      displayName: 'Executive Management',
      error: `Referenced manager "${trimmed}" (${inactiveMatch.employeeId}) is Inactive.`,
    };
  }

  return {
    resolvedId: null,
    displayName: 'Executive Management',
    error: `Referenced reporting manager "${trimmed}" was not found as an active Manager.`,
  };
}

interface EmployeeInputPayload {
  employeeId?: string;
  fullName?: string;
  email?: string;
  phone?: string;
  department?: string;
  designation?: string;
  joiningDate?: string;
  relievingDate?: string | null;
  relieveReason?: string;
  relieveNotes?: string;
  shift?: string;
  role?: 'employee' | 'manager';
  isManager?: boolean;
  manager?: string | null;
  managerEmployeeId?: string | null;
  managerRef?: string | null;
  status?: 'Active' | 'On Probation' | 'Inactive';
  geofenceEnabled?: boolean;
  assignedGeofence?: string;
  grossSalary?: number | null;
  grossSalaryPaise?: number | null;
  initialPassword?: string;
  subordinateIds?: string[];
  reassignSubordinatesTo?: string | null;
}

function normalizeEmployeeId(raw: string): string {
  return (raw || '').trim().toUpperCase();
}

function sanitizeEmployeeAuditSnapshot(emp: Record<string, any> | null | undefined): Record<string, any> | null {
  if (!emp) return null;
  return {
    employeeId: emp.employeeId ?? emp.id ?? null,
    fullName: emp.fullName ?? null,
    email: emp.email ?? '',
    phone: emp.phone ?? '',
    department: emp.department ?? null,
    designation: emp.designation ?? null,
    joiningDate: emp.joiningDate ?? null,
    relievingDate: emp.relievingDate ?? null,
    managerEmployeeId: emp.managerEmployeeId ?? null,
    role: emp.role ?? null,
    status: emp.status ?? null,
    geofenceEnabled: emp.geofenceEnabled !== false,
    grossSalary: emp.grossSalary ?? null,
    grossSalaryPaise: emp.grossSalaryPaise ?? null,
    moneyPrecisionVersion: emp.moneyPrecisionVersion ?? null,
    mustChangePassword: Boolean(emp.mustChangePassword || emp.forcePasswordChange),
    authVersion: Number(emp.authVersion || 1),
  };
}

function validateAndParseGrossSalary(
  rawRupees: unknown,
  rawPaise: unknown
):
  | { ok: true; mode: 'omitted' | 'clear' }
  | { ok: true; mode: 'set'; paise: number; rupees: number }
  | { ok: false; error: string } {
  const isRupeeOmitted = rawRupees === undefined;
  const isPaiseOmitted = rawPaise === undefined;
  if (isRupeeOmitted && isPaiseOmitted) {
    return { ok: true, mode: 'omitted' };
  }

  const isRupeeClear = rawRupees === null || rawRupees === '';
  const isPaiseClear = rawPaise === null;

  if (isRupeeClear && (isPaiseOmitted || isPaiseClear)) {
    return { ok: true, mode: 'clear' };
  }
  if (isPaiseClear && (isRupeeOmitted || isRupeeClear)) {
    return { ok: true, mode: 'clear' };
  }
  if ((isRupeeClear && !isPaiseOmitted && !isPaiseClear) || (isPaiseClear && !isRupeeOmitted && !isRupeeClear)) {
    return {
      ok: false,
      error: 'Conflicting grossSalary clear and grossSalaryPaise value inputs.',
    };
  }

  const res = validateDualMoneyInput(rawPaise, rawRupees, {
    allowNegative: false,
    allowZero: true,
    maxPaise: MAX_SINGLE_MONEY_PAISE,
    maxDecimalPlaces: 2,
    fieldName: 'grossSalary',
    paiseFieldName: 'grossSalaryPaise',
  });
  if (!res.ok) {
    return res;
  }
  if (!res.provided || res.paise === undefined) {
    return { ok: true, mode: 'omitted' };
  }
  return {
    ok: true,
    mode: 'set',
    paise: res.paise,
    rupees: fromPaise(res.paise),
  };
}

const OPEN_CLAIM_STATUSES = ['Draft', 'Submitted', 'Returned'] as const;
const MAX_SAFE_TX_WRITES = 480;

type PendingRequestRollback = {
  path: string;
  hasManagerEmployeeId: boolean;
  managerEmployeeId: any;
};

type ClaimRollback = {
  path: string;
  hasManagerEmployeeId: boolean;
  managerEmployeeId: any;
  hasManagerName: boolean;
  managerName: any;
};

type PendingWorkflowSnaps = {
  pendingLeavesSnap: FirebaseFirestore.QuerySnapshot;
  pendingCancelLeavesSnap: FirebaseFirestore.QuerySnapshot;
  pendingRegsSnap: FirebaseFirestore.QuerySnapshot;
  pendingOvertimeSnap: FirebaseFirestore.QuerySnapshot;
  pendingSettlementsSnap: FirebaseFirestore.QuerySnapshot;
  openClaimsSnap: FirebaseFirestore.QuerySnapshot;
};

async function readCompanyOpenWorkflowsInTx(
  tx: FirebaseFirestore.Transaction,
  db: FirebaseFirestore.Firestore,
  companyId: string
): Promise<PendingWorkflowSnaps> {
  const [
    pendingLeavesSnap,
    pendingCancelLeavesSnap,
    pendingRegsSnap,
    pendingOvertimeSnap,
    pendingSettlementsSnap,
    openClaimsSnap,
  ] = await Promise.all([
    tx.get(db.collection(`companies/${companyId}/leave_requests`).where('status', '==', 'Pending')),
    tx.get(
      db
        .collection(`companies/${companyId}/leave_requests`)
        .where('cancellationStatus', '==', 'Pending')
    ),
    tx.get(
      db
        .collection(`companies/${companyId}/regularization_requests`)
        .where('status', '==', 'Pending')
    ),
    tx.get(
      db
        .collection(`companies/${companyId}/overtime_requests`)
        .where('status', '==', 'Pending')
    ),
    tx.get(
      db
        .collection(`companies/${companyId}/leave_settlement_proposals`)
        .where('status', 'in', ['Pending_Admin', 'Pending'])
    ),
    tx.get(
      db
        .collection(`companies/${companyId}/claims`)
        .where('status', 'in', [...OPEN_CLAIM_STATUSES])
    ),
  ]);
  return {
    pendingLeavesSnap,
    pendingCancelLeavesSnap,
    pendingRegsSnap,
    pendingOvertimeSnap,
    pendingSettlementsSnap,
    openClaimsSnap,
  };
}

function syncWorkflowsForEmployeeMapInTx(
  tx: FirebaseFirestore.Transaction,
  snaps: PendingWorkflowSnaps,
  employeeTargetMap: Map<string, { managerEmployeeId: string | null; managerName: string }>,
  pendingRequestRollbacks: PendingRequestRollback[],
  claimRollbacks: ClaimRollback[],
  baseWriteCount: number
) {
  if (employeeTargetMap.size === 0) return;

  const seenReqPaths = new Set<string>();
  const plannedReqUpdates: Array<{
    docSnap: FirebaseFirestore.QueryDocumentSnapshot;
    targetMgrId: string | null;
  }> = [];

  const collectReqDocs = (docs: FirebaseFirestore.QueryDocumentSnapshot[]) => {
    for (const docSnap of docs) {
      if (seenReqPaths.has(docSnap.ref.path)) continue;
      const d = docSnap.data();
      const empUpper = String(d?.employeeId || '').trim().toUpperCase();
      const target = employeeTargetMap.get(empUpper);
      if (!target) continue;
      if (
        normalizeOptionalEmployeeId(d?.managerEmployeeId) ===
        normalizeOptionalEmployeeId(target.managerEmployeeId)
      ) {
        continue;
      }
      seenReqPaths.add(docSnap.ref.path);
      plannedReqUpdates.push({ docSnap, targetMgrId: target.managerEmployeeId });
    }
  };

  collectReqDocs(snaps.pendingLeavesSnap.docs);
  collectReqDocs(snaps.pendingCancelLeavesSnap.docs);
  collectReqDocs(snaps.pendingRegsSnap.docs);
  collectReqDocs(snaps.pendingOvertimeSnap.docs);
  collectReqDocs(snaps.pendingSettlementsSnap.docs);

  const seenClaimPaths = new Set<string>();
  const plannedClaimUpdates: Array<{
    docSnap: FirebaseFirestore.QueryDocumentSnapshot;
    targetMgrId: string | null;
    targetMgrName: string;
  }> = [];

  for (const cl of snaps.openClaimsSnap.docs) {
    if (seenClaimPaths.has(cl.ref.path)) continue;
    const d = cl.data();
    const st = String(d?.status || '');
    if (st !== 'Draft' && st !== 'Submitted' && st !== 'Returned') continue;
    const empUpper = String(d?.employeeId || '').trim().toUpperCase();
    const target = employeeTargetMap.get(empUpper);
    if (!target) continue;
    const curMgrNorm = normalizeOptionalEmployeeId(d?.managerEmployeeId);
    const nextMgrNorm = normalizeOptionalEmployeeId(target.managerEmployeeId);
    if (curMgrNorm === nextMgrNorm && String(d?.managerName || '') === target.managerName) {
      continue;
    }
    seenClaimPaths.add(cl.ref.path);
    plannedClaimUpdates.push({
      docSnap: cl,
      targetMgrId: target.managerEmployeeId,
      targetMgrName: target.managerName,
    });
  }

  const totalWrites = baseWriteCount + plannedReqUpdates.length + plannedClaimUpdates.length;
  if (totalWrites > MAX_SAFE_TX_WRITES) {
    const err: any = new Error(
      `Reassignment affects ${totalWrites} records, exceeding the safe single-transaction limit (${MAX_SAFE_TX_WRITES}). Please reassign subordinates in smaller batches.`
    );
    err.statusCode = 409;
    throw err;
  }

  for (const item of plannedReqUpdates) {
    const d = item.docSnap.data();
    pendingRequestRollbacks.push({
      path: item.docSnap.ref.path,
      hasManagerEmployeeId: Object.prototype.hasOwnProperty.call(d, 'managerEmployeeId'),
      managerEmployeeId: d.managerEmployeeId,
    });
    tx.update(item.docSnap.ref, { managerEmployeeId: normalizeOptionalEmployeeId(item.targetMgrId) });
  }

  for (const item of plannedClaimUpdates) {
    const d = item.docSnap.data();
    claimRollbacks.push({
      path: item.docSnap.ref.path,
      hasManagerEmployeeId: Object.prototype.hasOwnProperty.call(d, 'managerEmployeeId'),
      managerEmployeeId: d.managerEmployeeId,
      hasManagerName: Object.prototype.hasOwnProperty.call(d, 'managerName'),
      managerName: d.managerName,
    });
    tx.update(item.docSnap.ref, {
      managerEmployeeId: normalizeOptionalEmployeeId(item.targetMgrId),
      managerName: item.targetMgrName,
    });
  }
}

function validateDatesOrder(joiningDate: string | null | undefined, relievingDate: string | null | undefined): string | null {
  if (joiningDate && !isValidIsoDate(joiningDate)) {
    return `Invalid joiningDate "${joiningDate}". Expected valid YYYY-MM-DD calendar date.`;
  }
  if (relievingDate && !isValidIsoDate(relievingDate)) {
    return `Invalid relievingDate "${relievingDate}". Expected valid YYYY-MM-DD calendar date.`;
  }
  if (joiningDate && relievingDate && relievingDate < joiningDate) {
    return `Relieving date (${relievingDate}) cannot precede joining date (${joiningDate}).`;
  }
  return null;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const op = String((req.query as Record<string, any>)?.op || (req.body as Record<string, any>)?.op || '').trim();
  if (op === 'shift-assignments') {
    return handleShiftAssignmentsRequest(req, res);
  }
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }

  let caller;
  try {
    caller = await requireVerifiedCaller(req, ['admin']);
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 401, { error: err?.message || 'Forbidden' });
  }

  const db = getAdminDb();
  const auth = getAdminAuth();
  const clientIp = getClientIp(req);
  const { action, payload, employees: batchRows } = (req.body || {}) as {
    action?:
    | 'create'
    | 'update'
    | 'set_status'
    | 'reset_password'
    | 'bulk_import'
    | 'toggle_geofence'
    | 'normalize_manager_ids';
    payload?: EmployeeInputPayload & { batchSize?: number; dryRun?: boolean };
    employees?: EmployeeInputPayload[];
  };

  try {
    if (action === 'create') {
      const p = payload || {};
      const empId = normalizeEmployeeId(p.employeeId || '');
      const fullName = (p.fullName || '').trim();

      if (!EMP_ID_REGEX.test(empId) || empId === 'ADMIN') {
        return sendJson(res, 400, {
          error: 'Valid unique Employee ID (2-24 alphanumeric characters, not ADMIN) is required.',
        });
      }
      if (!fullName) {
        return sendJson(res, 400, { error: 'Full name is required.' });
      }

      if (p.status !== undefined && !VALID_STATUSES.has(p.status)) {
        return sendJson(res, 400, { error: 'Invalid status. Expected Active, On Probation, or Inactive.' });
      }
      const initialStatus: 'Active' | 'On Probation' | 'Inactive' = p.status || 'Active';

      const istToday = getIstNowParts().dateStr;
      const joiningDate = (p.joiningDate !== undefined ? String(p.joiningDate) : istToday).trim();
      const rawRelievingDate =
        initialStatus === 'Inactive'
          ? (typeof p.relievingDate === 'string' && p.relievingDate.trim() ? p.relievingDate.trim() : istToday)
          : p.relievingDate
            ? String(p.relievingDate).trim()
            : null;
      const dateErr = validateDatesOrder(joiningDate, rawRelievingDate);
      if (dateErr) {
        return sendJson(res, 400, { error: dateErr });
      }

      const gsCheck = validateAndParseGrossSalary(p.grossSalary, p.grossSalaryPaise);
      if (!gsCheck.ok) {
        return sendJson(res, 400, { error: gsCheck.error });
      }

      let initialPwd: string;
      if (p.initialPassword !== undefined && String(p.initialPassword).trim() !== '') {
        const candidatePwd = String(p.initialPassword).trim();
        if (candidatePwd.length < 8) {
          return sendJson(res, 400, { error: 'Initial password must be at least 8 characters.' });
        }
        initialPwd = candidatePwd;
      } else {
        initialPwd = generateStrongTempPassword(12);
      }

      const targetRole: 'employee' | 'manager' = p.role === 'manager' || p.isManager ? 'manager' : 'employee';
      const empRef = db.doc(`companies/${caller.companyId}/employees/${empId}`);
      const mapRef = db.doc(`sys_auth_directory/${authDirectoryDocId(caller.companyId, empId)}`);

      const [existingEmp, existingMap] = await Promise.all([empRef.get(), mapRef.get()]);
      if (existingEmp.exists || existingMap.exists) {
        return sendJson(res, 409, { error: `Employee ID ${empId} already exists in this company.` });
      }

      const managerEmployeeId = normalizeOptionalEmployeeId(p.managerEmployeeId);
      let managerDisplayName = 'Executive Management';

      if (managerEmployeeId) {
        if (managerEmployeeId === empId) {
          return sendJson(res, 400, { error: 'An employee cannot report to themselves.' });
        }
        const mgrSnap = await db.doc(`companies/${caller.companyId}/employees/${managerEmployeeId}`).get();
        if (
          !mgrSnap.exists ||
          String(mgrSnap.data()?.role || '').trim().toLowerCase() !== 'manager' ||
          mgrSnap.data()?.status === 'Inactive'
        ) {
          return sendJson(res, 400, {
            error: `Selected reporting manager (${managerEmployeeId}) must be an active Manager in this company.`,
          });
        }
        managerDisplayName = `${mgrSnap.data()?.fullName} (${mgrSnap.data()?.designation || 'Manager'})`;
      }

      // Validate all subordinateIds BEFORE touching Firebase Auth
      const uniqueSubIds: string[] = [];
      if (targetRole === 'manager' && Array.isArray(p.subordinateIds)) {
        const seenSubs = new Set<string>();
        for (const rawSubId of p.subordinateIds) {
          const subId = normalizeEmployeeId(rawSubId);
          if (!subId || seenSubs.has(subId)) continue;
          if (subId === empId || subId === 'ADMIN') {
            return sendJson(res, 400, { error: `Invalid subordinate assignment "${subId}".` });
          }
          const subSnap = await db.doc(`companies/${caller.companyId}/employees/${subId}`).get();
          if (!subSnap.exists || subSnap.data()?.role === 'admin') {
            return sendJson(res, 400, { error: `Subordinate employee ${subId} does not exist in this company.` });
          }
          seenSubs.add(subId);
          uniqueSubIds.push(subId);
        }
      }

      // Phase B2: Pre-check company subscription employee limit BEFORE touching Firebase Auth
      let preCreateMaxLimit: number | null = null;
      if (initialStatus !== 'Inactive') {
        const compSnapPre = await db.doc(`companies/${caller.companyId}`).get();
        const subLimit = compSnapPre.data()?.subscription?.maxEmployeeLimit;
        if (typeof subLimit === 'number' && Number.isInteger(subLimit) && subLimit > 0) {
          preCreateMaxLimit = subLimit;
          const activeCountPre = await countActiveSubscriptionEmployees(db, caller.companyId);
          if (activeCountPre + 1 > subLimit) {
            return sendJson(res, 403, {
              error: `Employee limit reached (${activeCountPre}/${subLimit}). Upgrade your subscription package to add more active employees.`,
              code: 'EMPLOYEE_LIMIT_REACHED',
              employeeUsage: computeEmployeeUsage(activeCountPre, subLimit),
            });
          }
        }
      }

      // All validation succeeded — now create Auth user with strict rollback on downstream failure
      const internalAuthEmail = `u.${crypto.randomUUID()}@auth.atenhr.invalid`;
      let createdAuthUid: string | null = null;
      try {
        const authUser = await auth.createUser({
          email: internalAuthEmail,
          password: initialPwd,
          displayName: fullName,
          disabled: initialStatus === 'Inactive',
        });
        createdAuthUid = authUser.uid;

        const customClaims = {
          companyId: caller.companyId,
          employeeId: empId,
          role: targetRole,
          authVersion: 1,
        };
        await auth.setCustomUserClaims(createdAuthUid, customClaims);

        const nowIso = new Date().toISOString();
        const employeeDoc: Record<string, any> = {
          id: empId,
          companyId: caller.companyId,
          employeeId: empId,
          authUid: createdAuthUid,
          role: targetRole,
          isManager: targetRole === 'manager',
          fullName,
          email: (p.email || '').trim(),
          phone: (p.phone || '').trim(),
          department: (p.department || 'General').trim(),
          designation: (p.designation || (targetRole === 'manager' ? 'Manager' : 'Specialist')).trim(),
          joiningDate,
          relievingDate: rawRelievingDate,
          managerEmployeeId,
          manager: managerEmployeeId ? managerDisplayName : 'Executive Management',
          shift: (p.shift || 'Assigned Shift').trim(),
          status: initialStatus,
          geofenceEnabled: p.geofenceEnabled !== false,
          assignedGeofence:
            p.geofenceEnabled !== false
              ? p.assignedGeofence || 'Office Geofence'
              : 'Exempted / Flexible',
          ...(gsCheck.mode === 'set'
            ? {
              grossSalary: gsCheck.rupees,
              grossSalaryPaise: gsCheck.paise,
              moneyPrecisionVersion: MONEY_PRECISION_VERSION,
            }
            : {}),
          avatarUrl: `https://ui-avatars.com/api/?name=${encodeURIComponent(fullName)}&background=123B66&color=fff`,
          todayStatus: 'Absent',
          authVersion: 1,
          mustChangePassword: true,
          forcePasswordChange: true,
          createdAt: nowIso,
          updatedAt: nowIso,
        };

        const pendingLimitWarning = await db.runTransaction<{
          warningLevel: string;
          usagePercent: number;
          activeCount: number;
          maxLimit: number;
        } | null>(async (tx) => {
          let txLimitWarning: {
            warningLevel: string;
            usagePercent: number;
            activeCount: number;
            maxLimit: number;
          } | null = null;
          const [txEmpSnap, txMapSnap] = await Promise.all([tx.get(empRef), tx.get(mapRef)]);
          if (txEmpSnap.exists || txMapSnap.exists) {
            const dupErr: any = new Error(`Employee ID ${empId} already exists in this company.`);
            dupErr.statusCode = 409;
            throw dupErr;
          }

          if (managerEmployeeId) {
            const txMgrSnap = await tx.get(db.doc(`companies/${caller.companyId}/employees/${managerEmployeeId}`));
            if (
              !txMgrSnap.exists ||
              String(txMgrSnap.data()?.role || '').trim().toLowerCase() !== 'manager' ||
              txMgrSnap.data()?.status === 'Inactive'
            ) {
              const mgrErr: any = new Error(`Selected reporting manager (${managerEmployeeId}) is no longer active.`);
              mgrErr.statusCode = 400;
              throw mgrErr;
            }
          }

          const subSnaps = await Promise.all(
            uniqueSubIds.map((subId) => tx.get(db.doc(`companies/${caller.companyId}/employees/${subId}`)))
          );
          for (let i = 0; i < subSnaps.length; i++) {
            if (!subSnaps[i].exists || subSnaps[i].data()?.role === 'admin') {
              const subErr: any = new Error(`Subordinate employee ${uniqueSubIds[i]} no longer exists.`);
              subErr.statusCode = 400;
              throw subErr;
            }
          }

          // Phase B2: Concurrency-safe employee limit check inside transaction (projected role/status only)
          if (initialStatus !== 'Inactive' && preCreateMaxLimit !== null) {
            const [compTxSnap, empsTxSnap] = await Promise.all([
              tx.get(db.doc(`companies/${caller.companyId}`)),
              tx.get(
                db
                  .collection(`companies/${caller.companyId}/employees`)
                  .where('role', 'in', ['employee', 'manager', 'Employee', 'Manager'])
                  .select('role', 'status')
              ),
            ]);
            const txLimit = compTxSnap.data()?.subscription?.maxEmployeeLimit;
            if (typeof txLimit === 'number' && Number.isInteger(txLimit) && txLimit > 0) {
              let txActiveCount = 0;
              for (const d of empsTxSnap.docs) {
                if (isCountedSubscriptionEmployee(d.data())) txActiveCount += 1;
              }
              if (txActiveCount + 1 > txLimit) {
                const limitErr: any = new Error(
                  `Employee limit reached (${txActiveCount}/${txLimit}). Upgrade your subscription package to add more active employees.`
                );
                limitErr.statusCode = 403;
                throw limitErr;
              }
              const nextUsage = computeEmployeeUsage(txActiveCount + 1, txLimit);
              if (nextUsage.warningLevel !== 'none') {
                txLimitWarning = {
                  warningLevel: nextUsage.warningLevel,
                  usagePercent: nextUsage.usagePercent,
                  activeCount: nextUsage.activeCount,
                  maxLimit: txLimit,
                };
              }
            }
          }

          const initialLeaveBal = await buildInitialLeaveBalanceInTx(tx, db, {
            companyId: caller.companyId,
            employeeId: empId,
            targetDate: nowIso.slice(0, 10),
            nowIso,
          });

          const createWorkflowSnaps =
            subSnaps.length > 0
              ? await readCompanyOpenWorkflowsInTx(tx, db, caller.companyId)
              : null;

          tx.create(mapRef, {
            companyId: caller.companyId,
            loginId: empId,
            employeeId: empId,
            authUid: createdAuthUid,
            internalAuthEmail,
            role: targetRole,
            authVersion: 1,
            mustChangePassword: true,
            forcePasswordChange: true,
            createdAt: FieldValue.serverTimestamp(),
          });
          tx.create(empRef, employeeDoc);
          tx.create(db.doc(`companies/${caller.companyId}/leave_balances/${empId}`), initialLeaveBal);

          const selfManagerLabel = `${fullName} (${employeeDoc.designation})`;
          const createSubTargetMap = new Map<string, { managerEmployeeId: string | null; managerName: string }>();
          for (const subSnap of subSnaps) {
            tx.update(subSnap.ref, {
              managerEmployeeId: empId,
              manager: selfManagerLabel,
              updatedAt: nowIso,
            });
            createSubTargetMap.set(subSnap.id.toUpperCase(), {
              managerEmployeeId: empId,
              managerName: selfManagerLabel,
            });
          }

          if (createWorkflowSnaps && createSubTargetMap.size > 0) {
            syncWorkflowsForEmployeeMapInTx(
              tx,
              createWorkflowSnaps,
              createSubTargetMap,
              [],
              [],
              4 + subSnaps.length
            );
          }

          appendAuditLogInTx(tx, db, {
            companyId: caller.companyId,
            actorEmployeeId: caller.employeeId,
            actorRole: caller.role,
            action: 'EMPLOYEE_CREATED',
            targetType: 'employee',
            targetId: empId,
            ipAddress: clientIp,
            before: null,
            after: sanitizeEmployeeAuditSnapshot(employeeDoc),
            details: {
              role: targetRole,
              managerEmployeeId,
              subordinatesAssignedCount: uniqueSubIds.length,
            },
          });

          return txLimitWarning;
        });

        const admins = await resolveCompanyAdminRecipients(db, caller.companyId);
        if (pendingLimitWarning) {
          const w = pendingLimitWarning;
          await dispatchNotificationSafely(
            {
              eventType: 'EMPLOYEE_LIMIT_WARNING',
              companyId: caller.companyId,
              category: 'billing',
              title:
                w.warningLevel === 'blocked_100'
                  ? 'Employee Allowance Reached (100%)'
                  : `Employee Allowance Warning (${w.usagePercent}%)`,
              message: `Active employees: ${w.activeCount}/${w.maxLimit} (${w.usagePercent}%).`,
              entityType: 'company',
              entityId: caller.companyId,
              actionUrl: '/settings?tab=billing',
              idempotencyKey: `emp_limit_warn:${caller.companyId}:${w.activeCount}:${w.maxLimit}:${w.warningLevel}`,
              priority: 'important',
            },
            admins,
            { db }
          );
        }
        await dispatchNotificationSafely(
          {
            eventType: 'EMPLOYEE_CREATED',
            companyId: caller.companyId,
            category: 'system',
            title: 'New Employee Added',
            message: `${fullName} (${empId}) has been added to the company directory.`,
            entityType: 'employee',
            entityId: empId,
            actionUrl: '/employee-management',
            idempotencyKey: `employee_created:${caller.companyId}:${empId}`,
          },
          admins,
          { db, excludeUid: caller.uid }
        );

        return sendJson(res, 201, {
          employee: employeeDoc,
          tempPassword: initialPwd,
        });
      } catch (err: any) {
        if (createdAuthUid) {
          await auth.deleteUser(createdAuthUid).catch((delErr) => {
            console.error('Auth rollback deleteUser failed during employee create:', {
              companyId: caller.companyId,
              employeeId: empId,
              authUid: createdAuthUid,
              message: delErr?.message,
            });
          });
        }
        return sendJson(res, err?.statusCode || 500, {
          error: err?.message || 'Failed to create employee cleanly.',
        });
      }
    }

    if (action === 'update') {
      const p = payload || {};
      const empId = normalizeEmployeeId(p.employeeId || '');
      if (!empId || empId === 'ADMIN') {
        return sendJson(res, 400, { error: 'Cannot modify ADMIN through employee editor.' });
      }
      if (empId === caller.employeeId.toUpperCase()) {
        return sendJson(res, 403, { error: 'Self-modification through employee administration is restricted.' });
      }

      if (p.status !== undefined && !VALID_STATUSES.has(p.status)) {
        return sendJson(res, 400, { error: 'Invalid employee status value.' });
      }

      const gsCheck = validateAndParseGrossSalary(p.grossSalary, p.grossSalaryPaise);
      if (!gsCheck.ok) {
        return sendJson(res, 400, { error: gsCheck.error });
      }

      const empRef = db.doc(`companies/${caller.companyId}/employees/${empId}`);
      const mapRef = db.doc(`sys_auth_directory/${authDirectoryDocId(caller.companyId, empId)}`);
      const preEmpSnap = await empRef.get();
      if (!preEmpSnap.exists) {
        return sendJson(res, 404, { error: `Employee ${empId} not found.` });
      }
      const preExisting = preEmpSnap.data()!;
      if (preExisting.role === 'admin') {
        return sendJson(res, 403, { error: 'Cannot modify Company Admin through employee editor.' });
      }

      const rawPreRole = String(preExisting.role || '').trim().toLowerCase();
      const rawParamRole = typeof p.role === 'string' ? p.role.trim().toLowerCase() : '';
      const nextRole: 'employee' | 'manager' =
        rawParamRole === 'manager' || p.isManager === true
          ? 'manager'
          : rawParamRole === 'employee' || p.isManager === false
            ? 'employee'
            : rawPreRole === 'manager'
              ? 'manager'
              : 'employee';
      const nextStatus: 'Active' | 'On Probation' | 'Inactive' = p.status || preExisting.status;
      const nextJoiningDate = p.joiningDate !== undefined ? String(p.joiningDate).trim() : String(preExisting.joiningDate || '').trim();
      const istToday = getIstNowParts().dateStr;
      let nextRelievingDate: string | null = preExisting.relievingDate || null;
      if (nextStatus === 'Inactive') {
        const candidateRel =
          p.relievingDate !== undefined && p.relievingDate !== null
            ? String(p.relievingDate).trim()
            : '';
        nextRelievingDate = candidateRel || preExisting.relievingDate || istToday;
      } else if (p.relievingDate === null || p.status !== undefined) {
        nextRelievingDate = null;
      } else if (p.relievingDate !== undefined) {
        nextRelievingDate = String(p.relievingDate).trim() || null;
      }

      const dateErr = validateDatesOrder(nextJoiningDate, nextRelievingDate);
      if (dateErr) {
        return sendJson(res, 400, { error: dateErr });
      }

      // Validate target reporting manager
      let nextManagerId: string | null = normalizeOptionalEmployeeId(preExisting.managerEmployeeId);
      let nextManagerDisplay = preExisting.manager || 'Executive Management';
      if (nextRole === 'manager' && p.managerEmployeeId === undefined && p.isManager === true) {
        nextManagerId = normalizeOptionalEmployeeId(preExisting.managerEmployeeId);
      }
      if (p.managerEmployeeId !== undefined) {
        nextManagerId = normalizeOptionalEmployeeId(p.managerEmployeeId);
        if (nextManagerId) {
          if (nextManagerId === empId) {
            return sendJson(res, 400, { error: 'Employee cannot be assigned as their own manager.' });
          }
          const mgrSnap = await db.doc(`companies/${caller.companyId}/employees/${nextManagerId}`).get();
          if (
            !mgrSnap.exists ||
            String(mgrSnap.data()?.role || '').trim().toLowerCase() !== 'manager' ||
            mgrSnap.data()?.status === 'Inactive'
          ) {
            return sendJson(res, 400, { error: `Invalid reporting manager ${nextManagerId}.` });
          }
          nextManagerDisplay = `${mgrSnap.data()?.fullName} (${mgrSnap.data()?.designation || 'Manager'})`;
        } else {
          nextManagerDisplay = 'Executive Management';
        }
      }

      // Validate replacement manager when removing/demoting subordinates
      const reassignManagerId = normalizeOptionalEmployeeId(p.reassignSubordinatesTo);
      if (reassignManagerId) {
        if (reassignManagerId === empId) {
          return sendJson(res, 400, { error: 'Cannot reassign subordinates to the same employee.' });
        }
        const repMgrSnap = await db.doc(`companies/${caller.companyId}/employees/${reassignManagerId}`).get();
        if (
          !repMgrSnap.exists ||
          String(repMgrSnap.data()?.role || '').trim().toLowerCase() !== 'manager' ||
          repMgrSnap.data()?.status === 'Inactive'
        ) {
          return sendJson(res, 400, { error: `Reassignment target (${reassignManagerId}) must be an active Manager.` });
        }
      }

      // Validate all subordinateIds BEFORE transaction
      const requestedSubIds: string[] = [];
      if (nextRole === 'manager' && Array.isArray(p.subordinateIds)) {
        const seenSubs = new Set<string>();
        for (const rawId of p.subordinateIds) {
          const subId = normalizeEmployeeId(rawId);
          if (!subId || seenSubs.has(subId)) continue;
          if (subId === empId || subId === 'ADMIN') {
            return sendJson(res, 400, { error: `Invalid subordinate assignment "${subId}".` });
          }
          const subSnap = await db.doc(`companies/${caller.companyId}/employees/${subId}`).get();
          if (!subSnap.exists || subSnap.data()?.role === 'admin') {
            return sendJson(res, 400, { error: `Subordinate employee ${subId} not found in company.` });
          }
          seenSubs.add(subId);
          requestedSubIds.push(subId);
        }
      }

      const nowIso = new Date().toISOString();
      return await withEmployeeAuthLock(db, caller.companyId, empId, 'admin_update', async () => {
        const txOutcome = await db.runTransaction(async (tx) => {
          const [
            empSnap,
            mapSnap,
            allCompanyEmpsSnap,
            compSnapForUpdate,
          ] = await Promise.all([
            tx.get(empRef),
            tx.get(mapRef),
            tx.get(
              db
                .collection(`companies/${caller.companyId}/employees`)
                .select('employeeId', 'role', 'status', 'managerEmployeeId', 'manager', 'fullName', 'designation', 'updatedAt')
            ),
            tx.get(db.doc(`companies/${caller.companyId}`)),
          ]);
          if (empSnap.exists) {
            const existingForCap = empSnap.data()!;
            const resolvedNextStatus = p.status !== undefined ? p.status : existingForCap.status;
            if (existingForCap.status === 'Inactive' && resolvedNextStatus !== 'Inactive' && existingForCap.role !== 'admin') {
              const txLimit = compSnapForUpdate.data()?.subscription?.maxEmployeeLimit;
              if (typeof txLimit === 'number' && Number.isInteger(txLimit) && txLimit > 0) {
                let txActiveCount = 0;
                for (const d of allCompanyEmpsSnap.docs) {
                  if (isCountedSubscriptionEmployee(d.data())) txActiveCount += 1;
                }
                if (txActiveCount + 1 > txLimit) {
                  const limitErr: any = new Error(
                    `Employee limit reached (${txActiveCount}/${txLimit}). Upgrade your subscription package before reactivating this employee.`
                  );
                  limitErr.statusCode = 403;
                  throw limitErr;
                }
              }
            }
          }

          if (!empSnap.exists) {
            const err: any = new Error(`Employee ${empId} no longer exists.`);
            err.statusCode = 404;
            throw err;
          }
          const existing = empSnap.data()!;
          const mapData = mapSnap.exists ? mapSnap.data()! : null;

          let reassignLabel = 'Executive Management';
          if (reassignManagerId) {
            const repDoc = allCompanyEmpsSnap.docs.find((d) => d.id.toUpperCase() === reassignManagerId)?.data();
            if (
              !repDoc ||
              String(repDoc.role || '').trim().toLowerCase() !== 'manager' ||
              repDoc.status === 'Inactive'
            ) {
              const err: any = new Error(`Reassignment manager (${reassignManagerId}) is invalid or inactive.`);
              err.statusCode = 400;
              throw err;
            }
            reassignLabel = `${repDoc.fullName} (${repDoc.designation || 'Manager'})`;
          }

          const nextFullName = p.fullName ? p.fullName.trim() : existing.fullName;
          if (!nextFullName) {
            const err: any = new Error('Full name cannot be empty.');
            err.statusCode = 400;
            throw err;
          }
          const nextDesignation = p.designation ? p.designation.trim() : existing.designation;
          const roleChanged = nextRole !== existing.role;
          const statusChanged = nextStatus !== existing.status;
          const prevVersion = Number(mapData?.authVersion || existing.authVersion || 1);
          const nextVersion = roleChanged || statusChanged ? prevVersion + 1 : prevVersion;

          const updates: Record<string, any> = {
            fullName: nextFullName,
            email: p.email !== undefined ? p.email.trim() : existing.email,
            phone: p.phone !== undefined ? p.phone.trim() : existing.phone,
            department: p.department ? p.department.trim() : existing.department,
            designation: nextDesignation,
            joiningDate: nextJoiningDate,
            relievingDate: nextRelievingDate,
            shift: p.shift ? p.shift.trim() : existing.shift,
            role: nextRole,
            isManager: nextRole === 'manager',
            managerEmployeeId: nextManagerId,
            manager: nextManagerDisplay,
            status: nextStatus,
            geofenceEnabled: p.geofenceEnabled !== undefined ? p.geofenceEnabled : existing.geofenceEnabled,
            assignedGeofence:
              p.geofenceEnabled === false
                ? 'Exempted / Flexible'
                : p.assignedGeofence || existing.assignedGeofence,
            authVersion: nextVersion,
            updatedAt: nowIso,
          };
          if (gsCheck.mode === 'clear') {
            updates.grossSalary = FieldValue.delete();
            updates.grossSalaryPaise = FieldValue.delete();
          } else if (gsCheck.mode === 'set') {
            updates.grossSalary = gsCheck.rupees;
            updates.grossSalaryPaise = gsCheck.paise;
            updates.moneyPrecisionVersion = MONEY_PRECISION_VERSION;
          }

          const mergedAfter = {
            ...existing,
            ...updates,
            grossSalary:
              gsCheck.mode === 'clear'
                ? null
                : gsCheck.mode === 'set'
                  ? gsCheck.rupees
                  : existing.grossSalary,
            grossSalaryPaise:
              gsCheck.mode === 'clear'
                ? null
                : gsCheck.mode === 'set'
                  ? gsCheck.paise
                  : existing.grossSalaryPaise,
            moneyPrecisionVersion:
              gsCheck.mode === 'set' ? MONEY_PRECISION_VERSION : existing.moneyPrecisionVersion,
          };

          const subordinateRollbackMap = new Map<
            string,
            {
              path: string;
              hasManagerEmployeeId: boolean;
              managerEmployeeId: any;
              hasManager: boolean;
              manager: any;
              hasUpdatedAt: boolean;
              updatedAt: any;
            }
          >();
          const captureSubordinateSnapshot = (docSnap: FirebaseFirestore.QueryDocumentSnapshot) => {
            if (subordinateRollbackMap.has(docSnap.ref.path)) return;
            const d = docSnap.data();
            subordinateRollbackMap.set(docSnap.ref.path, {
              path: docSnap.ref.path,
              hasManagerEmployeeId: Object.prototype.hasOwnProperty.call(d, 'managerEmployeeId'),
              managerEmployeeId: d.managerEmployeeId,
              hasManager: Object.prototype.hasOwnProperty.call(d, 'manager'),
              manager: d.manager,
              hasUpdatedAt: Object.prototype.hasOwnProperty.call(d, 'updatedAt'),
              updatedAt: d.updatedAt,
            });
          };

          const prevMgrNorm = normalizeOptionalEmployeeId(existing.managerEmployeeId);
          const directMgrChanged = prevMgrNorm !== nextManagerId;
          const isManagerDemotedOrDeactivated =
            String(existing.role || '').trim().toLowerCase() === 'manager' &&
            (nextRole !== 'manager' || nextStatus === 'Inactive');
          const isManagerSubordinateEdit =
            !isManagerDemotedOrDeactivated && nextRole === 'manager' && Array.isArray(p.subordinateIds);

          const existingSubDocs = allCompanyEmpsSnap.docs.filter(
            (d) => normalizeOptionalEmployeeId(d.data()?.managerEmployeeId) === empId
          );
          const needsWorkflowSync =
            directMgrChanged ||
            (isManagerDemotedOrDeactivated && existingSubDocs.length > 0) ||
            (isManagerSubordinateEdit && (existingSubDocs.length > 0 || requestedSubIds.length > 0));

          const updateWorkflowSnaps = needsWorkflowSync
            ? await readCompanyOpenWorkflowsInTx(tx, db, caller.companyId)
            : null;

          const pendingRequestRollbacks: PendingRequestRollback[] = [];
          const claimRollbacks: ClaimRollback[] = [];

          tx.update(empRef, updates);
          if ((roleChanged || statusChanged) && mapSnap.exists) {
            tx.update(mapRef, { role: nextRole, authVersion: nextVersion });
          }

          // Normalize & update direct subordinate reports deterministically (case-insensitive)
          const workflowTargetMap = new Map<
            string,
            { managerEmployeeId: string | null; managerName: string }
          >();

          if (isManagerDemotedOrDeactivated) {
            for (const docSnap of existingSubDocs) {
              captureSubordinateSnapshot(docSnap);
              const targetMgr = reassignManagerId || null;
              tx.update(docSnap.ref, {
                managerEmployeeId: targetMgr,
                manager: reassignLabel,
                updatedAt: nowIso,
              });
              workflowTargetMap.set(docSnap.id.toUpperCase(), {
                managerEmployeeId: targetMgr,
                managerName: reassignLabel,
              });
            }
          } else if (isManagerSubordinateEdit) {
            const selectedSet = new Set(requestedSubIds);
            for (const docSnap of existingSubDocs) {
              if (!selectedSet.has(docSnap.id.toUpperCase())) {
                captureSubordinateSnapshot(docSnap);
                const targetMgr = reassignManagerId || null;
                tx.update(docSnap.ref, {
                  managerEmployeeId: targetMgr,
                  manager: reassignLabel,
                  updatedAt: nowIso,
                });
                workflowTargetMap.set(docSnap.id.toUpperCase(), {
                  managerEmployeeId: targetMgr,
                  managerName: reassignLabel,
                });
              }
            }
            const selfLabel = `${nextFullName} (${nextDesignation})`;
            for (const subId of selectedSet) {
              const subDoc = allCompanyEmpsSnap.docs.find((d) => d.id.toUpperCase() === subId);
              if (!subDoc) {
                const err: any = new Error(`Subordinate employee ${subId} not found.`);
                err.statusCode = 400;
                throw err;
              }
              captureSubordinateSnapshot(subDoc);
              tx.update(subDoc.ref, {
                managerEmployeeId: empId,
                manager: selfLabel,
                updatedAt: nowIso,
              });
              workflowTargetMap.set(subDoc.id.toUpperCase(), {
                managerEmployeeId: empId,
                managerName: selfLabel,
              });
            }
          }

          if (directMgrChanged) {
            workflowTargetMap.set(empId.toUpperCase(), {
              managerEmployeeId: nextManagerId,
              managerName: nextManagerDisplay,
            });
          }

          if (updateWorkflowSnaps && workflowTargetMap.size > 0) {
            syncWorkflowsForEmployeeMapInTx(
              tx,
              updateWorkflowSnaps,
              workflowTargetMap,
              pendingRequestRollbacks,
              claimRollbacks,
              3 + subordinateRollbackMap.size
            );
          }

          const beforeSnap = sanitizeEmployeeAuditSnapshot(existing)!;
          const afterSnap = sanitizeEmployeeAuditSnapshot(mergedAfter)!;
          const changedFields = Object.keys(afterSnap).filter(
            (k) => JSON.stringify(beforeSnap[k]) !== JSON.stringify(afterSnap[k])
          );

          appendAuditLogInTx(tx, db, {
            companyId: caller.companyId,
            actorEmployeeId: caller.employeeId,
            actorRole: caller.role,
            action: 'EMPLOYEE_UPDATED',
            targetType: 'employee',
            targetId: empId,
            ipAddress: clientIp,
            before: beforeSnap,
            after: afterSnap,
            details: { changedFields, roleChanged, statusChanged, nextRole, nextStatus },
          });

          return {
            existing,
            mergedAfter,
            roleChanged,
            statusChanged,
            prevVersion,
            nextVersion,
            nextRole,
            nextStatus,
            subordinateRollbacks: Array.from(subordinateRollbackMap.values()),
            pendingRequestRollbacks,
            claimRollbacks,
          };
        });

        // Sync Firebase Auth if role or status changed, with full compensating rollback if Auth fails
        if ((txOutcome.roleChanged || txOutcome.statusChanged) && txOutcome.existing.authUid) {
          const uid = String(txOutcome.existing.authUid);
          const prevClaims = {
            companyId: caller.companyId,
            employeeId: empId,
            role: txOutcome.existing.role,
            authVersion: txOutcome.prevVersion,
          };
          let authDisabledUpdated = false;
          let authClaimsUpdated = false;
          try {
            await auth.updateUser(uid, { disabled: txOutcome.nextStatus === 'Inactive' });
            authDisabledUpdated = true;
            await auth.setCustomUserClaims(uid, {
              companyId: caller.companyId,
              employeeId: empId,
              role: txOutcome.nextRole,
              authVersion: txOutcome.nextVersion,
            });
            authClaimsUpdated = true;
            await auth.revokeRefreshTokens(uid);
          } catch (authErr: any) {
            if (authClaimsUpdated) {
              await auth.setCustomUserClaims(uid, prevClaims).catch(() => { });
            }
            if (authDisabledUpdated) {
              await auth.updateUser(uid, { disabled: txOutcome.existing.status === 'Inactive' }).catch(() => { });
            }
            await db
              .runTransaction(async (tx) => {
                const [mSnap, subSnaps, reqSnaps, claimSnaps] = await Promise.all([
                  tx.get(mapRef),
                  Promise.all(txOutcome.subordinateRollbacks.map((s) => tx.get(db.doc(s.path)))),
                  Promise.all(txOutcome.pendingRequestRollbacks.map((r) => tx.get(db.doc(r.path)))),
                  Promise.all(txOutcome.claimRollbacks.map((c) => tx.get(db.doc(c.path)))),
                ]);

                tx.set(empRef, txOutcome.existing);
                if (mSnap.exists) {
                  tx.update(mapRef, {
                    role: txOutcome.existing.role,
                    authVersion: txOutcome.prevVersion,
                  });
                }

                for (let i = 0; i < txOutcome.subordinateRollbacks.length; i++) {
                  if (!subSnaps[i].exists) continue;
                  const s = txOutcome.subordinateRollbacks[i];
                  tx.update(db.doc(s.path), {
                    managerEmployeeId: s.hasManagerEmployeeId ? s.managerEmployeeId : FieldValue.delete(),
                    manager: s.hasManager ? s.manager : FieldValue.delete(),
                    updatedAt: s.hasUpdatedAt ? s.updatedAt : FieldValue.delete(),
                  });
                }

                for (let i = 0; i < txOutcome.pendingRequestRollbacks.length; i++) {
                  if (!reqSnaps[i].exists) continue;
                  const r = txOutcome.pendingRequestRollbacks[i];
                  tx.update(db.doc(r.path), {
                    managerEmployeeId: r.hasManagerEmployeeId ? r.managerEmployeeId : FieldValue.delete(),
                  });
                }

                for (let i = 0; i < txOutcome.claimRollbacks.length; i++) {
                  if (!claimSnaps[i].exists) continue;
                  const c = txOutcome.claimRollbacks[i];
                  tx.update(db.doc(c.path), {
                    managerEmployeeId: c.hasManagerEmployeeId ? c.managerEmployeeId : FieldValue.delete(),
                    managerName: c.hasManagerName ? c.managerName : FieldValue.delete(),
                  });
                }

                appendAuditLogInTx(tx, db, {
                  companyId: caller.companyId,
                  actorEmployeeId: caller.employeeId,
                  actorRole: caller.role,
                  action: 'EMPLOYEE_UPDATE_ROLLED_BACK',
                  targetType: 'employee',
                  targetId: empId,
                  ipAddress: clientIp,
                  before: sanitizeEmployeeAuditSnapshot(txOutcome.mergedAfter),
                  after: sanitizeEmployeeAuditSnapshot(txOutcome.existing),
                  details: {
                    reason: authErr?.message || 'Firebase Auth synchronization failed',
                    rolledBackSubordinatesCount: txOutcome.subordinateRollbacks.length,
                    rolledBackRequestsCount: txOutcome.pendingRequestRollbacks.length,
                    rolledBackClaimsCount: txOutcome.claimRollbacks.length,
                  },
                });
              })
              .catch((rbErr) => {
                console.error('Compensating rollback failed in employee update:', rbErr);
              });
            return sendJson(res, 500, {
              error: 'Failed to synchronize Firebase Auth credentials; employee update rolled back cleanly.',
            });
          }
        }

        return sendJson(res, 200, { employee: txOutcome.mergedAfter });
      });
    }

    if (action === 'set_status' || action === 'toggle_geofence') {
      const p = payload || {};
      const empId = normalizeEmployeeId(p.employeeId || '');
      if (!empId || empId === 'ADMIN') {
        return sendJson(res, 400, { error: 'Invalid target employee.' });
      }
      if (empId === caller.employeeId.toUpperCase()) {
        return sendJson(res, 403, { error: 'Self-modification through employee status action is prohibited.' });
      }

      const empRef = db.doc(`companies/${caller.companyId}/employees/${empId}`);
      const nowIso = new Date().toISOString();

      if (action === 'toggle_geofence') {
        const geoOutcome = await db.runTransaction(async (tx) => {
          const snap = await tx.get(empRef);
          if (!snap.exists) {
            const err: any = new Error('Employee not found.');
            err.statusCode = 404;
            throw err;
          }
          const emp = snap.data()!;
          if (emp.role === 'admin') {
            const err: any = new Error('Cannot toggle geofence on Company Admin.');
            err.statusCode = 403;
            throw err;
          }
          const prevGeo = emp.geofenceEnabled !== false;
          const prevAssigned = emp.assignedGeofence || null;
          const nextGeo = p.geofenceEnabled !== undefined ? Boolean(p.geofenceEnabled) : !prevGeo;
          const nextAssigned = nextGeo
            ? prevAssigned && prevAssigned !== 'Exempted / Flexible'
              ? prevAssigned
              : 'Office Geofence'
            : 'Exempted / Flexible';

          tx.update(empRef, {
            geofenceEnabled: nextGeo,
            assignedGeofence: nextAssigned,
            updatedAt: nowIso,
          });
          appendAuditLogInTx(tx, db, {
            companyId: caller.companyId,
            actorEmployeeId: caller.employeeId,
            actorRole: caller.role,
            action: 'EMPLOYEE_GEOFENCE_TOGGLED',
            targetType: 'employee',
            targetId: empId,
            ipAddress: clientIp,
            before: { geofenceEnabled: prevGeo, assignedGeofence: prevAssigned },
            after: { geofenceEnabled: nextGeo, assignedGeofence: nextAssigned },
            details: { geofenceEnabled: nextGeo },
          });
          return { nextGeo };
        });
        return sendJson(res, 200, { employeeId: empId, geofenceEnabled: geoOutcome.nextGeo });
      }

      if (p.status !== undefined && !VALID_STATUSES.has(p.status)) {
        return sendJson(res, 400, { error: 'Invalid status. Expected Active, On Probation, or Inactive.' });
      }
      if (p.relievingDate !== undefined && p.relievingDate !== null && String(p.relievingDate).trim() !== '') {
        if (!isValidIsoDate(String(p.relievingDate).trim())) {
          return sendJson(res, 400, { error: 'Relieving date must be a valid YYYY-MM-DD calendar date.' });
        }
      }

      const mapRef = db.doc(`sys_auth_directory/${authDirectoryDocId(caller.companyId, empId)}`);
      return await withEmployeeAuthLock(db, caller.companyId, empId, 'admin_set_status', async () => {
        const statusTx = await db.runTransaction(async (tx) => {
          const [snap, mapSnap, compSnapStatus, empsSnapStatus] = await Promise.all([
            tx.get(empRef),
            tx.get(mapRef),
            tx.get(db.doc(`companies/${caller.companyId}`)),
            tx.get(
              db
                .collection(`companies/${caller.companyId}/employees`)
                .where('role', 'in', ['employee', 'manager', 'Employee', 'Manager'])
                .select('role', 'status', 'managerEmployeeId', 'manager', 'updatedAt')
            ),
          ]);
          if (!snap.exists) {
            const err: any = new Error('Employee not found.');
            err.statusCode = 404;
            throw err;
          }
          const emp = snap.data()!;
          if (emp.role === 'admin') {
            const err: any = new Error('Company Admin status cannot be altered via employee actions.');
            err.statusCode = 403;
            throw err;
          }

          const nextStatus = p.status || (emp.status === 'Inactive' ? 'Active' : 'Inactive');
          if (emp.status === 'Inactive' && nextStatus !== 'Inactive') {
            const txLimit = compSnapStatus.data()?.subscription?.maxEmployeeLimit;
            if (typeof txLimit === 'number' && Number.isInteger(txLimit) && txLimit > 0) {
              let txActiveCount = 0;
              for (const d of empsSnapStatus.docs) {
                if (isCountedSubscriptionEmployee(d.data())) txActiveCount += 1;
              }
              if (txActiveCount + 1 > txLimit) {
                const limitErr: any = new Error(
                  `Employee limit reached (${txActiveCount}/${txLimit}). Upgrade your subscription package before reactivating this employee.`
                );
                limitErr.statusCode = 403;
                throw limitErr;
              }
            }
          }
          const istToday = getIstNowParts().dateStr;
          let nextRelievingDate: string | null = null;
          if (nextStatus === 'Inactive') {
            const candidateDate = typeof p.relievingDate === 'string' ? p.relievingDate.trim() : '';
            nextRelievingDate = candidateDate || emp.relievingDate || istToday;
          }

          const dErr = validateDatesOrder(emp.joiningDate, nextRelievingDate);
          if (dErr) {
            const err: any = new Error(dErr);
            err.statusCode = 400;
            throw err;
          }

          const prevVersion = Number(mapSnap.data()?.authVersion || emp.authVersion || 1);
          const nextVersion = prevVersion + 1;

          const statusUpdate: Record<string, any> = {
            status: nextStatus,
            relievingDate: nextRelievingDate,
            authVersion: nextVersion,
            updatedAt: nowIso,
          };
          if (nextStatus === 'Inactive') {
            if (p.relieveReason !== undefined) statusUpdate.relieveReason = String(p.relieveReason).slice(0, 160);
            if (p.relieveNotes !== undefined) statusUpdate.relieveNotes = String(p.relieveNotes).slice(0, 500);
          }

          const isManagerDeactivating =
            String(emp.role || '').trim().toLowerCase() === 'manager' && nextStatus === 'Inactive';
          const deactivatingSubDocs = isManagerDeactivating
            ? empsSnapStatus.docs.filter(
              (d) => normalizeOptionalEmployeeId(d.data()?.managerEmployeeId) === empId
            )
            : [];
          const statusWorkflowSnaps =
            deactivatingSubDocs.length > 0
              ? await readCompanyOpenWorkflowsInTx(tx, db, caller.companyId)
              : null;

          const statusSubordinateRollbacks: Array<{
            path: string;
            hasManagerEmployeeId: boolean;
            managerEmployeeId: any;
            hasManager: boolean;
            manager: any;
            hasUpdatedAt: boolean;
            updatedAt: any;
          }> = [];
          const statusPendingRequestRollbacks: PendingRequestRollback[] = [];
          const statusClaimRollbacks: ClaimRollback[] = [];

          tx.update(empRef, statusUpdate);
          if (mapSnap.exists) {
            tx.update(mapRef, { authVersion: nextVersion });
          }

          if (deactivatingSubDocs.length > 0) {
            const deactTargetMap = new Map<
              string,
              { managerEmployeeId: string | null; managerName: string }
            >();
            for (const docSnap of deactivatingSubDocs) {
              const d = docSnap.data();
              statusSubordinateRollbacks.push({
                path: docSnap.ref.path,
                hasManagerEmployeeId: Object.prototype.hasOwnProperty.call(d, 'managerEmployeeId'),
                managerEmployeeId: d.managerEmployeeId,
                hasManager: Object.prototype.hasOwnProperty.call(d, 'manager'),
                manager: d.manager,
                hasUpdatedAt: Object.prototype.hasOwnProperty.call(d, 'updatedAt'),
                updatedAt: d.updatedAt,
              });
              tx.update(docSnap.ref, {
                managerEmployeeId: null,
                manager: 'Executive Management',
                updatedAt: nowIso,
              });
              deactTargetMap.set(docSnap.id.toUpperCase(), {
                managerEmployeeId: null,
                managerName: 'Executive Management',
              });
            }
            if (statusWorkflowSnaps) {
              syncWorkflowsForEmployeeMapInTx(
                tx,
                statusWorkflowSnaps,
                deactTargetMap,
                statusPendingRequestRollbacks,
                statusClaimRollbacks,
                3 + statusSubordinateRollbacks.length
              );
            }
          }

          appendAuditLogInTx(tx, db, {
            companyId: caller.companyId,
            actorEmployeeId: caller.employeeId,
            actorRole: caller.role,
            action: nextStatus === 'Inactive' ? 'EMPLOYEE_DEACTIVATED' : 'EMPLOYEE_ACTIVATED',
            targetType: 'employee',
            targetId: empId,
            ipAddress: clientIp,
            before: {
              status: emp.status,
              relievingDate: emp.relievingDate || null,
              authVersion: prevVersion,
            },
            after: {
              status: nextStatus,
              relievingDate: nextRelievingDate,
              authVersion: nextVersion,
            },
            details: {
              nextStatus,
              relievingDate: nextRelievingDate,
              reassignedSubordinatesCount: deactivatingSubDocs.length,
              ...(p.relieveReason ? { relieveReason: String(p.relieveReason).slice(0, 160) } : {}),
            },
          });

          return {
            emp,
            hasMap: mapSnap.exists,
            nextStatus,
            nextRelievingDate,
            prevVersion,
            nextVersion,
            subordinateRollbacks: statusSubordinateRollbacks,
            pendingRequestRollbacks: statusPendingRequestRollbacks,
            claimRollbacks: statusClaimRollbacks,
          };
        });

        const uid = String(statusTx.emp.authUid || '').trim();
        if (uid) {
          const prevClaims = {
            companyId: caller.companyId,
            employeeId: empId,
            role: statusTx.emp.role,
            authVersion: statusTx.prevVersion,
          };
          let authDisabledUpdated = false;
          let authClaimsUpdated = false;
          try {
            await auth.updateUser(uid, { disabled: statusTx.nextStatus === 'Inactive' });
            authDisabledUpdated = true;
            await auth.setCustomUserClaims(uid, {
              companyId: caller.companyId,
              employeeId: empId,
              role: statusTx.emp.role,
              authVersion: statusTx.nextVersion,
            });
            authClaimsUpdated = true;
            await auth.revokeRefreshTokens(uid);
          } catch (authErr: any) {
            if (authClaimsUpdated) {
              await auth.setCustomUserClaims(uid, prevClaims).catch(() => { });
            }
            if (authDisabledUpdated) {
              await auth.updateUser(uid, { disabled: statusTx.emp.status === 'Inactive' }).catch(() => { });
            }
            await db
              .runTransaction(async (tx) => {
                const [subSnaps, reqSnaps, claimSnaps] = await Promise.all([
                  Promise.all(statusTx.subordinateRollbacks.map((s) => tx.get(db.doc(s.path)))),
                  Promise.all(statusTx.pendingRequestRollbacks.map((r) => tx.get(db.doc(r.path)))),
                  Promise.all(statusTx.claimRollbacks.map((c) => tx.get(db.doc(c.path)))),
                ]);

                tx.set(empRef, statusTx.emp);
                if (statusTx.hasMap) {
                  tx.update(mapRef, { authVersion: statusTx.prevVersion });
                }
                for (let i = 0; i < statusTx.subordinateRollbacks.length; i++) {
                  if (!subSnaps[i].exists) continue;
                  const s = statusTx.subordinateRollbacks[i];
                  tx.update(db.doc(s.path), {
                    managerEmployeeId: s.hasManagerEmployeeId ? s.managerEmployeeId : FieldValue.delete(),
                    manager: s.hasManager ? s.manager : FieldValue.delete(),
                    updatedAt: s.hasUpdatedAt ? s.updatedAt : FieldValue.delete(),
                  });
                }
                for (let i = 0; i < statusTx.pendingRequestRollbacks.length; i++) {
                  if (!reqSnaps[i].exists) continue;
                  const r = statusTx.pendingRequestRollbacks[i];
                  tx.update(db.doc(r.path), {
                    managerEmployeeId: r.hasManagerEmployeeId ? r.managerEmployeeId : FieldValue.delete(),
                  });
                }
                for (let i = 0; i < statusTx.claimRollbacks.length; i++) {
                  if (!claimSnaps[i].exists) continue;
                  const c = statusTx.claimRollbacks[i];
                  tx.update(db.doc(c.path), {
                    managerEmployeeId: c.hasManagerEmployeeId ? c.managerEmployeeId : FieldValue.delete(),
                    managerName: c.hasManagerName ? c.managerName : FieldValue.delete(),
                  });
                }
                appendAuditLogInTx(tx, db, {
                  companyId: caller.companyId,
                  actorEmployeeId: caller.employeeId,
                  actorRole: caller.role,
                  action: 'EMPLOYEE_STATUS_ROLLED_BACK',
                  targetType: 'employee',
                  targetId: empId,
                  ipAddress: clientIp,
                  before: {
                    status: statusTx.nextStatus,
                    relievingDate: statusTx.nextRelievingDate,
                    authVersion: statusTx.nextVersion,
                  },
                  after: {
                    status: statusTx.emp.status,
                    relievingDate: statusTx.emp.relievingDate || null,
                    authVersion: statusTx.prevVersion,
                  },
                  details: { reason: authErr?.message || 'Auth status update failed' },
                });
              })
              .catch((rbErr) => {
                console.error('Status rollback failed:', rbErr);
              });
            return sendJson(res, 500, {
              error: 'Failed to update Firebase Auth status; employee status change rolled back safely.',
            });
          }
        }

        try {
          const statusAdmins = await resolveCompanyAdminRecipients(db, caller.companyId);
          const isDeactivated = statusTx.nextStatus === 'Inactive';
          await dispatchNotificationSafely(
            {
              eventType: isDeactivated ? 'EMPLOYEE_DEACTIVATED' : 'EMPLOYEE_ACTIVATED',
              companyId: caller.companyId,
              category: 'system',
              title: isDeactivated ? 'Employee Deactivated' : 'Employee Reactivated',
              message: `${String(statusTx.emp?.fullName || empId)} (${empId}) status changed to ${statusTx.nextStatus}.`,
              entityType: 'employee',
              entityId: empId,
              actionUrl: '/employee-management',
              idempotencyKey: `emp_status:${caller.companyId}:${empId}:${statusTx.nextStatus}:${new Date().toISOString().slice(0, 16)}`,
            },
            statusAdmins,
            { db, excludeUid: caller.uid }
          );
        } catch (notifErr: any) {
          console.warn(`[notification] employee status dispatch skipped: ${String(notifErr?.message || 'unknown').slice(0, 120)}`);
        }

        return sendJson(res, 200, {
          employeeId: empId,
          status: statusTx.nextStatus,
          relievingDate: statusTx.nextRelievingDate,
        });
      });
    }

    if (action === 'reset_password') {
      const p = payload || {};
      const empId = normalizeEmployeeId(p.employeeId || '');
      if (!empId || empId === 'ADMIN') {
        return sendJson(res, 400, { error: 'Invalid target employee ID.' });
      }
      if (empId === caller.employeeId.toUpperCase()) {
        return sendJson(res, 403, { error: 'Self password reset through Employee Directory is prohibited.' });
      }

      let tempPassword: string;
      if (p.initialPassword !== undefined && String(p.initialPassword).trim() !== '') {
        const candidatePwd = String(p.initialPassword).trim();
        if (candidatePwd.length < 8) {
          return sendJson(res, 400, { error: 'Temporary password must be at least 8 characters.' });
        }
        tempPassword = candidatePwd;
      } else {
        tempPassword = generateStrongTempPassword(12);
      }

      const empRef = db.doc(`companies/${caller.companyId}/employees/${empId}`);
      const mapRef = db.doc(`sys_auth_directory/${authDirectoryDocId(caller.companyId, empId)}`);
      const resetIso = new Date().toISOString();

      return await withEmployeeAuthLock(db, caller.companyId, empId, 'admin_reset_password', async () => {
        // Atomic Firestore transition + audit FIRST so Auth password never changes ahead of forced rotation flags
        const resetTx = await db.runTransaction(async (tx) => {
          const [empSnap, mapSnap] = await Promise.all([tx.get(empRef), tx.get(mapRef)]);
          if (!empSnap.exists || !mapSnap.exists) {
            const err: any = new Error('Employee authentication record not found.');
            err.statusCode = 404;
            throw err;
          }
          const targetData = empSnap.data()!;
          const mapData = mapSnap.data()!;
          if (targetData.role === 'admin') {
            const err: any = new Error('Forbidden: Company Admin credentials cannot be reset via Employee Directory.');
            err.statusCode = 403;
            throw err;
          }
          const uid = String(targetData.authUid || '').trim();
          if (!uid) {
            const err: any = new Error('Employee authentication UID is missing.');
            err.statusCode = 400;
            throw err;
          }

          const prevVersion = Number(mapData.authVersion || targetData.authVersion || 1);
          const nextVersion = prevVersion + 1;
          const prevMustChange = Boolean(mapData.mustChangePassword || targetData.mustChangePassword);
          const prevForceChange = Boolean(mapData.forcePasswordChange || targetData.forcePasswordChange);

          tx.update(mapRef, {
            mustChangePassword: true,
            forcePasswordChange: true,
            authVersion: nextVersion,
            passwordResetAt: FieldValue.serverTimestamp(),
          });
          tx.update(empRef, {
            mustChangePassword: true,
            forcePasswordChange: true,
            authVersion: nextVersion,
            updatedAt: resetIso,
          });
          appendAuditLogInTx(tx, db, {
            companyId: caller.companyId,
            actorEmployeeId: caller.employeeId,
            actorRole: caller.role,
            action: 'PASSWORD_RESET_BY_ADMIN',
            targetType: 'employee',
            targetId: empId,
            ipAddress: clientIp,
            before: {
              authVersion: prevVersion,
              mustChangePassword: prevMustChange,
              forcePasswordChange: prevForceChange,
            },
            after: {
              authVersion: nextVersion,
              mustChangePassword: true,
              forcePasswordChange: true,
            },
            details: {
              authVersion: nextVersion,
              forcePasswordChange: true,
            },
          });

          return {
            uid,
            role: targetData.role,
            prevVersion,
            nextVersion,
            prevMustChange,
            prevForceChange,
            prevUpdatedAt: targetData.updatedAt || null,
          };
        });

        const rollbackFirestoreReset = async (reason: string) => {
          await db
            .runTransaction(async (tx) => {
              tx.update(mapRef, {
                mustChangePassword: resetTx.prevMustChange,
                forcePasswordChange: resetTx.prevForceChange,
                authVersion: resetTx.prevVersion,
              });
              tx.update(empRef, {
                mustChangePassword: resetTx.prevMustChange,
                forcePasswordChange: resetTx.prevForceChange,
                authVersion: resetTx.prevVersion,
                updatedAt: resetTx.prevUpdatedAt || resetIso,
              });
              appendAuditLogInTx(tx, db, {
                companyId: caller.companyId,
                actorEmployeeId: caller.employeeId,
                actorRole: caller.role,
                action: 'PASSWORD_RESET_ROLLED_BACK',
                targetType: 'employee',
                targetId: empId,
                ipAddress: clientIp,
                before: { authVersion: resetTx.nextVersion, forcePasswordChange: true },
                after: {
                  authVersion: resetTx.prevVersion,
                  mustChangePassword: resetTx.prevMustChange,
                  forcePasswordChange: resetTx.prevForceChange,
                },
                details: { reason },
              });
            })
            .catch((rbErr) => {
              console.error('Reset password rollback failed:', rbErr);
            });
        };

        // Stage 2: Revoke existing refresh tokens BEFORE mutating password so rollback is completely clean if revoke fails
        try {
          await auth.revokeRefreshTokens(resetTx.uid);
        } catch (revErr: any) {
          await rollbackFirestoreReset(revErr?.message || 'Session revocation failed before password update');
          return sendJson(res, 500, {
            error: 'Failed to revoke existing sessions before password reset; previous credential state preserved.',
          });
        }

        // Stage 3: Update password in Firebase Auth (still safe to roll back Firestore if this fails before changing Auth)
        try {
          await auth.updateUser(resetTx.uid, { password: tempPassword });
        } catch (pwdErr: any) {
          await rollbackFirestoreReset(pwdErr?.message || 'Auth password reset failed');
          return sendJson(res, 500, {
            error: 'Failed to update password in Firebase Auth; previous credential state preserved.',
          });
        }

        // Stage 4: Sync custom claims with bounded retries; if transient outage persists, login reconciles claims safely
        const targetClaims = {
          companyId: caller.companyId,
          employeeId: empId,
          role: resetTx.role,
          authVersion: resetTx.nextVersion,
        };
        const backoffMs = [0, 40, 120];
        let claimsSynced = false;
        let lastClaimsErr: any = null;
        for (let attempt = 0; attempt < backoffMs.length; attempt++) {
          if (backoffMs[attempt] > 0) {
            await new Promise((resolve) => setTimeout(resolve, backoffMs[attempt]));
          }
          try {
            await auth.setCustomUserClaims(resetTx.uid, targetClaims);
            claimsSynced = true;
            break;
          } catch (err: any) {
            lastClaimsErr = err;
          }
        }

        if (!claimsSynced) {
          const claimsDeferredWarning =
            'Temporary password is active and prior sessions were revoked, but security claims sync was delayed and will reconcile automatically on the employee’s next sign-in.';
          await writeCompanyAuditLog({
            companyId: caller.companyId,
            actorEmployeeId: caller.employeeId,
            actorRole: caller.role,
            action: 'PASSWORD_RESET_CLAIMS_SYNC_DEFERRED',
            targetType: 'employee',
            targetId: empId,
            ipAddress: clientIp,
            before: { authVersion: resetTx.prevVersion },
            after: { authVersion: resetTx.nextVersion, claimsSyncPending: true },
            details: {
              authVersion: resetTx.nextVersion,
              reason: lastClaimsErr?.message || 'Custom claims update failed after retries',
            },
          }).catch((logErr) => {
            console.error('Deferred claims audit write error:', logErr?.message || logErr);
          });

          return sendJson(res, 200, {
            employeeId: empId,
            tempPassword,
            mustChangePassword: true,
            forcePasswordChange: true,
            claimsSyncPending: true,
            warning: claimsDeferredWarning,
          });
        }

        return sendJson(res, 200, {
          employeeId: empId,
          tempPassword,
          mustChangePassword: true,
          forcePasswordChange: true,
          claimsSyncPending: false,
        });
      });
    }

    if (action === 'bulk_import') {
      const MAX_BULK_IMPORT_ROWS = 50;
      const rows = Array.isArray(batchRows) ? batchRows : [];
      if (rows.length === 0) {
        return sendJson(res, 400, { error: 'No employees provided in bulk import.' });
      }
      if (rows.length > MAX_BULK_IMPORT_ROWS) {
        return sendJson(res, 400, {
          error: `Bulk import is limited to a maximum of ${MAX_BULK_IMPORT_ROWS} employees per request (received ${rows.length}).`,
        });
      }

      const created: Array<{ employeeId: string; fullName: string; tempPassword: string }> = [];
      const errors: Array<{ employeeId: string; reason: string }> = [];

      // Load existing company managers so CSV Manager Name or Employee ID both resolve deterministically
      const [existingMgrSnap, preImportCompSnap] = await Promise.all([
        db
          .collection(`companies/${caller.companyId}/employees`)
          .where('role', 'in', ['manager', 'Manager'])
          .select('employeeId', 'fullName', 'designation', 'status')
          .get(),
        db.doc(`companies/${caller.companyId}`).get(),
      ]);
      const preImportMaxLimit = preImportCompSnap.data()?.subscription?.maxEmployeeLimit;
      const hasImportEmployeeCap =
        typeof preImportMaxLimit === 'number' && Number.isInteger(preImportMaxLimit) && preImportMaxLimit > 0;
      const managerPool: ManagerDirectoryRef[] = existingMgrSnap.docs.map((d) => {
        const data = d.data();
        return {
          employeeId: normalizeEmployeeId(String(data.employeeId || d.id)),
          fullName: String(data.fullName || ''),
          designation: data.designation ? String(data.designation) : undefined,
          status: data.status ? String(data.status) : 'Active',
        };
      });

      const seenBatchIds = new Set<string>();
      const isRowMgr = (r: EmployeeInputPayload) =>
        String(r.role || '').trim().toLowerCase() === 'manager' || Boolean(r.isManager);
      const sorted = [...rows].sort((a, b) =>
        Number(isRowMgr(a)) < Number(isRowMgr(b))
          ? 1
          : Number(isRowMgr(a)) > Number(isRowMgr(b))
            ? -1
            : 0
      );

      for (const row of sorted) {
        const empId = normalizeEmployeeId(row.employeeId || '');
        const fullName = (row.fullName || '').trim();
        if (!EMP_ID_REGEX.test(empId) || empId === 'ADMIN' || !fullName) {
          errors.push({ employeeId: empId || '(blank)', reason: 'Invalid Employee ID or missing Full Name.' });
          continue;
        }
        if (seenBatchIds.has(empId)) {
          errors.push({ employeeId: empId, reason: 'Duplicate Employee ID in CSV file.' });
          continue;
        }
        seenBatchIds.add(empId);

        const istToday = getIstNowParts().dateStr;
        const joiningDate = (row.joiningDate || istToday).trim();
        const dateErr = validateDatesOrder(joiningDate, row.relievingDate || null);
        if (dateErr) {
          errors.push({ employeeId: empId, reason: dateErr });
          continue;
        }

        const gsCheck = validateAndParseGrossSalary(row.grossSalary, row.grossSalaryPaise);
        if (!gsCheck.ok) {
          errors.push({ employeeId: empId, reason: gsCheck.error });
          continue;
        }

        if (row.initialPassword !== undefined && String(row.initialPassword).trim() !== '' && String(row.initialPassword).trim().length < 8) {
          errors.push({ employeeId: empId, reason: 'Initial password must be at least 8 characters.' });
          continue;
        }

        const targetRole: 'employee' | 'manager' = isRowMgr(row) ? 'manager' : 'employee';
        const rawManagerInput =
          row.managerRef !== undefined
            ? row.managerRef
            : row.managerEmployeeId !== undefined && row.managerEmployeeId !== null
              ? row.managerEmployeeId
              : row.manager;

        const mgrResolution =
          targetRole === 'manager' && !rawManagerInput
            ? { resolvedId: null, displayName: 'Executive Management' }
            : resolveManagerReference(rawManagerInput, managerPool, empId);

        if (mgrResolution.error) {
          errors.push({ employeeId: empId, reason: mgrResolution.error });
          continue;
        }

        const empRef = db.doc(`companies/${caller.companyId}/employees/${empId}`);
        const mapRef = db.doc(`sys_auth_directory/${authDirectoryDocId(caller.companyId, empId)}`);
        if ((await empRef.get()).exists || (await mapRef.get()).exists) {
          errors.push({ employeeId: empId, reason: 'Duplicate Employee ID already exists.' });
          continue;
        }

        const managerEmployeeId = normalizeOptionalEmployeeId(mgrResolution.resolvedId);
        const managerDisplay = mgrResolution.displayName;
        const designation = (row.designation || (targetRole === 'manager' ? 'Manager' : 'Specialist')).trim();
        const tempPassword =
          row.initialPassword && row.initialPassword.trim().length >= 8
            ? row.initialPassword.trim()
            : generateStrongTempPassword(12);
        const internalAuthEmail = `u.${crypto.randomUUID()}@auth.atenhr.invalid`;
        let createdUid: string | null = null;

        try {
          const authUser = await auth.createUser({
            email: internalAuthEmail,
            password: tempPassword,
            displayName: fullName,
            disabled: false,
          });
          createdUid = authUser.uid;
          await auth.setCustomUserClaims(createdUid, {
            companyId: caller.companyId,
            employeeId: empId,
            role: targetRole,
            authVersion: 1,
          });

          const nowIso = new Date().toISOString();
          const empRecord: Record<string, any> = {
            id: empId,
            companyId: caller.companyId,
            employeeId: empId,
            authUid: createdUid,
            role: targetRole,
            isManager: targetRole === 'manager',
            fullName,
            email: (row.email || '').trim(),
            phone: (row.phone || '').trim(),
            department: (row.department || 'General').trim(),
            designation,
            joiningDate,
            relievingDate: null,
            managerEmployeeId,
            manager: managerDisplay,
            shift: (row.shift || 'Assigned Shift').trim(),
            status: 'Active',
            geofenceEnabled: row.geofenceEnabled !== false,
            assignedGeofence:
              row.geofenceEnabled !== false
                ? row.assignedGeofence || 'Office Geofence'
                : 'Exempted / Flexible',
            ...(gsCheck.mode === 'set'
              ? {
                grossSalary: gsCheck.rupees,
                grossSalaryPaise: gsCheck.paise,
                moneyPrecisionVersion: MONEY_PRECISION_VERSION,
              }
              : {}),
            avatarUrl: `https://ui-avatars.com/api/?name=${encodeURIComponent(fullName)}&background=123B66&color=fff`,
            todayStatus: 'Absent',
            authVersion: 1,
            mustChangePassword: true,
            forcePasswordChange: true,
            createdAt: nowIso,
            updatedAt: nowIso,
          };

          await db.runTransaction(async (tx) => {
            const [txEmpSnap, txMapSnap, compTxSnap, empsTxSnap] = await Promise.all([
              tx.get(empRef),
              tx.get(mapRef),
              tx.get(db.doc(`companies/${caller.companyId}`)),
              hasImportEmployeeCap
                ? tx.get(
                  db
                    .collection(`companies/${caller.companyId}/employees`)
                    .where('role', 'in', ['employee', 'manager', 'Employee', 'Manager'])
                    .select('role', 'status')
                )
                : Promise.resolve(null),
            ]);
            if (txEmpSnap.exists || txMapSnap.exists) {
              throw new Error('Duplicate Employee ID already exists.');
            }
            const txLimit = compTxSnap.data()?.subscription?.maxEmployeeLimit;
            if (typeof txLimit === 'number' && Number.isInteger(txLimit) && txLimit > 0) {
              const countSnap =
                empsTxSnap ??
                (await tx.get(
                  db
                    .collection(`companies/${caller.companyId}/employees`)
                    .where('role', 'in', ['employee', 'manager', 'Employee', 'Manager'])
                    .select('role', 'status')
                ));
              let txActiveCount = 0;
              for (const d of countSnap.docs) {
                if (isCountedSubscriptionEmployee(d.data())) txActiveCount += 1;
              }
              if (txActiveCount + 1 > txLimit) {
                const limitErr: any = new Error(
                  `Employee limit reached (${txActiveCount}/${txLimit}). Upgrade your subscription package to add more active employees.`
                );
                limitErr.statusCode = 403;
                throw limitErr;
              }
            }

            const initialLeaveBal = await buildInitialLeaveBalanceInTx(tx, db, {
              companyId: caller.companyId,
              employeeId: empId,
              targetDate: nowIso.slice(0, 10),
              nowIso,
            });

            tx.create(mapRef, {
              companyId: caller.companyId,
              loginId: empId,
              employeeId: empId,
              authUid: createdUid,
              internalAuthEmail,
              role: targetRole,
              authVersion: 1,
              mustChangePassword: true,
              forcePasswordChange: true,
              createdAt: FieldValue.serverTimestamp(),
            });
            tx.create(empRef, empRecord);
            tx.create(db.doc(`companies/${caller.companyId}/leave_balances/${empId}`), initialLeaveBal);
          });

          if (targetRole === 'manager') {
            managerPool.push({ employeeId: empId, fullName, designation, status: 'Active' });
          }
          created.push({ employeeId: empId, fullName, tempPassword });
        } catch (rowErr: any) {
          if (createdUid) {
            await auth.deleteUser(createdUid).catch(() => { });
          }
          errors.push({ employeeId: empId, reason: rowErr?.message || 'Failed to provision row cleanly.' });
        }
      }

      await writeCompanyAuditLog({
        companyId: caller.companyId,
        actorEmployeeId: caller.employeeId,
        actorRole: caller.role,
        action: 'BULK_EMPLOYEE_IMPORT',
        targetType: 'employee',
        targetId: caller.companyId,
        ipAddress: clientIp,
        before: null,
        after: {
          createdEmployeeIds: created.map((c) => c.employeeId),
          failedEmployeeIds: errors.map((e) => e.employeeId),
        },
        details: { createdCount: created.length, errorCount: errors.length },
      });

      return sendJson(res, 200, { created, errors });
    }

    if (action === 'normalize_manager_ids') {
      const result = await runManagerIdNormalizationMigration({
        db,
        companyId: caller.companyId,
        actor: { employeeId: caller.employeeId, role: caller.role, ipAddress: clientIp },
        batchSize: payload?.batchSize,
        dryRun: payload?.dryRun !== false,
      });
      return sendJson(res, 200, result);
    }

    return sendJson(res, 400, { error: 'Unsupported action.' });
  } catch (err: any) {
    console.error('Admin employees API error:', err);
    return sendJson(res, err?.statusCode || 500, { error: err?.message || 'Employee administration request failed.' });
  }
}

export async function runManagerIdNormalizationMigration(params: {
  db: FirebaseFirestore.Firestore;
  companyId: string;
  actor: { employeeId: string; role: string; ipAddress?: string };
  batchSize?: number;
  dryRun?: boolean;
}) {
  const { db, companyId, actor } = params;
  const dryRun = params.dryRun !== false;
  const rawBatch = params.batchSize ?? 50;
  if (!Number.isInteger(rawBatch) || rawBatch < 1 || rawBatch > 50) {
    const err: any = new Error('batchSize must be an integer between 1 and 50.');
    err.statusCode = 400;
    throw err;
  }
  const batchSize = rawBatch;
  const migrationRef = db.doc(`companies/${companyId}/settings/manager_id_migration`);
  const lockOwner = `${actor.employeeId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const lockTtlMs = 60_000;

  const prevState = await db.runTransaction(async (tx) => {
    const snap = await tx.get(migrationRef);
    const existing = snap.exists ? (snap.data() as Record<string, any>) : null;
    if (!dryRun && existing?.completed === true) {
      return existing;
    }
    const nowMs = Date.now();
    if (existing?.lockOwner && typeof existing.lockExpiresAtMs === 'number' && existing.lockExpiresAtMs > nowMs) {
      const err: any = new Error('Manager ID normalization migration is already running for this company.');
      err.statusCode = 409;
      throw err;
    }
    tx.set(
      migrationRef,
      {
        companyId,
        lockOwner,
        lockExpiresAtMs: nowMs + lockTtlMs,
      },
      { merge: true }
    );
    return existing;
  });

  if (!dryRun && prevState?.completed === true) {
    return {
      companyId,
      status: 'Completed',
      dryRun: false,
      completed: true,
      hasMore: false,
      employeesScanned: Number(prevState.employeesScanned || 0),
      employeesNeedingUpdate: 0,
      employeesUpdated: Number(prevState.employeesUpdated || 0),
    };
  }

  try {
    const cursorKey = dryRun ? 'dryRunCursorId' : 'lastEmployeeCursorId';
    const currentCursor = prevState?.[cursorKey] ? String(prevState[cursorKey]) : null;

    let empQuery = db
      .collection(`companies/${companyId}/employees`)
      .orderBy(FieldPath.documentId())
      .select('employeeId', 'managerEmployeeId')
      .limit(batchSize + 1);
    if (currentCursor) {
      empQuery = empQuery.startAfter(currentCursor);
    }
    const empSnap = await empQuery.get();
    const hasMoreEmployees = empSnap.docs.length > batchSize;
    const pageDocs = hasMoreEmployees ? empSnap.docs.slice(0, batchSize) : empSnap.docs;

    let scannedDelta = 0;
    let needingUpdateDelta = 0;
    let updatedDelta = 0;
    let nextCursor = currentCursor;
    const nowIso = new Date().toISOString();

    for (const empDoc of pageDocs) {
      scannedDelta += 1;
      nextCursor = empDoc.id;
      const d = empDoc.data() || {};
      if (typeof d.managerEmployeeId !== 'string') continue;
      const rawMgr = d.managerEmployeeId;
      const normalizedMgr = normalizeOptionalEmployeeId(rawMgr);
      const needsUpdate = rawMgr !== normalizedMgr;
      if (!needsUpdate) continue;

      needingUpdateDelta += 1;
      if (!dryRun) {
        const updatedInTx = await db.runTransaction(async (tx) => {
          const freshSnap = await tx.get(empDoc.ref);
          if (!freshSnap.exists) return false;
          const freshRaw = freshSnap.data()?.managerEmployeeId;
          if (typeof freshRaw !== 'string') return false;
          const freshNorm = normalizeOptionalEmployeeId(freshRaw);
          if (freshRaw === freshNorm) return false;

          tx.update(empDoc.ref, {
            managerEmployeeId: freshNorm,
            updatedAt: nowIso,
          });
          appendAuditLogInTx(tx, db, {
            companyId,
            actorEmployeeId: actor.employeeId,
            actorRole: actor.role,
            action: 'MANAGER_ID_NORMALIZED',
            targetType: 'employee',
            targetId: empDoc.id,
            ipAddress: actor.ipAddress || 'system',
            before: { previousManagerEmployeeId: freshRaw },
            after: { managerEmployeeId: freshNorm },
          });
          return true;
        });
        if (updatedInTx) updatedDelta += 1;
      }
    }

    let completed = false;
    let nextVerifyCursorId: string | null = prevState?.verifyCursorId ? String(prevState.verifyCursorId) : null;
    if (!dryRun && !hasMoreEmployees) {
      let verifyQ = db
        .collection(`companies/${companyId}/employees`)
        .orderBy(FieldPath.documentId())
        .select('managerEmployeeId')
        .limit(batchSize + 1);
      if (nextVerifyCursorId) {
        verifyQ = verifyQ.startAfter(nextVerifyCursorId);
      }
      const verifySnap = await verifyQ.get();
      const hasMoreVerify = verifySnap.docs.length > batchSize;
      const verifyDocs = hasMoreVerify ? verifySnap.docs.slice(0, batchSize) : verifySnap.docs;

      let unnormalizedFound = false;
      let lastVerifyId = nextVerifyCursorId;
      for (const vDoc of verifyDocs) {
        const raw = vDoc.data()?.managerEmployeeId;
        if (typeof raw === 'string' && raw !== normalizeOptionalEmployeeId(raw)) {
          unnormalizedFound = true;
          break;
        }
        lastVerifyId = vDoc.id;
      }

      if (unnormalizedFound) {
        nextCursor = null;
        nextVerifyCursorId = null;
        completed = false;
      } else if (hasMoreVerify) {
        nextVerifyCursorId = lastVerifyId;
        completed = false;
      } else {
        nextVerifyCursorId = null;
        completed = true;
      }
    }

    const statePatch: Record<string, any> = dryRun
      ? {
        companyId,
        dryRunCursorId: hasMoreEmployees ? nextCursor : null,
        lastDryRunAt: nowIso,
        lastDryRunNeedingUpdate: needingUpdateDelta,
        lockOwner: null,
        lockExpiresAtMs: 0,
      }
      : {
        companyId,
        status: completed ? 'Completed' : 'InProgress',
        completed,
        lastEmployeeCursorId: nextCursor,
        verifyCursorId: nextVerifyCursorId,
        employeesScanned: Number(prevState?.employeesScanned || 0) + scannedDelta,
        employeesUpdated: Number(prevState?.employeesUpdated || 0) + updatedDelta,
        updatedAt: nowIso,
        updatedBy: actor.employeeId,
        lockOwner: null,
        lockExpiresAtMs: 0,
      };

    await migrationRef.set(statePatch, { merge: true });

    return {
      companyId,
      status: dryRun ? 'DryRun' : completed ? 'Completed' : 'InProgress',
      dryRun,
      completed,
      hasMore: dryRun ? hasMoreEmployees : !completed,
      employeesScanned: dryRun ? scannedDelta : statePatch.employeesScanned,
      employeesNeedingUpdate: needingUpdateDelta,
      employeesUpdated: dryRun ? 0 : statePatch.employeesUpdated,
    };
  } finally {
    await db
      .runTransaction(async (tx) => {
        const snap = await tx.get(migrationRef);
        if (snap.exists && snap.data()?.lockOwner === lockOwner) {
          tx.set(migrationRef, { lockOwner: null, lockExpiresAtMs: 0 }, { merge: true });
        }
      })
      .catch(() => { });
  }
}
