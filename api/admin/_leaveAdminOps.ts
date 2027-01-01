import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { FieldPath } from 'firebase-admin/firestore';
import {
  appendAuditLogInTx,
  getAdminDb,
  getClientIp,
  getCompanyNowParts,
  requireVerifiedCaller,
  sendJson,
} from '../_lib/firebaseAdmin.js';
import {
  EmployeeDirectoryItem,
  LeaveLedgerEntry,
  LeaveLedgerTxType,
} from '../../src/types/index.js';
import {
  computeLeaveYearBounds,
  reconcileLeaveCategoryBalance,
} from '../../src/utils/leavePolicyEngine.js';
import { normalizeToIsoDateString } from '../../src/utils/dateUtils.js';
import {
  acquireCompanyLeaveLock,
  loadEffectiveLeavePolicyInTx,
  releaseCompanyLeaveLock,
  verifyCompanyLeaveLockOwner,
} from './_leaveFoundation.js';
import { resolveTenantAuthoritativeTimezone } from './_attendanceFoundation.js';

const MAX_PAGE_SIZE = 50;
const DEFAULT_PAGE_SIZE = 25;
const DOC_ID_REGEX = /^[A-Za-z0-9_-]{1,128}$/;
const IDEMPOTENCY_KEY_REGEX = /^[A-Za-z0-9_-]{3,64}$/;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const LOCK_TTL_MS = 30_000;

function stripUndefined<T extends Record<string, any>>(obj: T): T {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as T;
}

function parsePageLimit(raw: unknown): { ok: true; value: number } | { ok: false; error: string } {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { ok: true, value: DEFAULT_PAGE_SIZE };
  }
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) {
    return { ok: false, error: `Invalid limit "${s}". Must be an integer between 1 and ${MAX_PAGE_SIZE}.` };
  }
  const n = Number(s);
  if (!Number.isInteger(n) || n < 1 || n > MAX_PAGE_SIZE) {
    return { ok: false, error: `Invalid limit ${n}. Must be between 1 and ${MAX_PAGE_SIZE}.` };
  }
  return { ok: true, value: n };
}

function validateCursorId(raw: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { ok: true, value: null };
  }
  const s = String(raw).trim();
  if (!DOC_ID_REGEX.test(s) || s.includes('..') || s.includes('/')) {
    return { ok: false, error: 'Invalid pagination cursor.' };
  }
  return { ok: true, value: s };
}

function isHalfDayIncrement(days: number): boolean {
  if (!Number.isFinite(days) || days <= 0 || days > 365) return false;
  const doubled = days * 2;
  return Math.abs(doubled - Math.round(doubled)) < 1e-6;
}

function buildLegacyPatch(categoryCode: string, reconciled: { available: number; creditedTotal: number; used: number }) {
  const legacyFieldMap: Record<string, 'casualLeave' | 'sickLeave' | 'earnedLeave'> = {
    CL: 'casualLeave',
    SL: 'sickLeave',
    EL: 'earnedLeave',
  };
  const legacyKey = legacyFieldMap[categoryCode];
  if (!legacyKey) return {};
  return {
    [legacyKey]: {
      available: reconciled.available,
      total: reconciled.creditedTotal,
      used: reconciled.used,
    },
  };
}

/**
 * Multiplexed Company Admin Leave Operations & Manual Balance Adjustments handler.
 * Routed through existing /api/admin/settings?op=leave-admin-ops.
 * Strictly Company Admin only (rejects Manager, Employee, Super Admin, and cross-tenant requests).
 */
export async function handleLeaveAdminOpsRequest(req: VercelRequest, res: VercelResponse) {
  const q = (req.query || {}) as Record<string, any>;
  const b = (req.body || {}) as Record<string, any>;
  const db = getAdminDb();

  let caller;
  try {
    caller = await requireVerifiedCaller(req, ['admin']);
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 401, {
      error: err?.message || 'Forbidden: Company Admin access required.',
    });
  }

  const requestedCompanyId = String(q.companyId || b.companyId || '').trim();
  if (requestedCompanyId && requestedCompanyId !== caller.companyId) {
    return sendJson(res, 403, { error: 'Forbidden: cross-company leave operations access denied.' });
  }

  const companyId = caller.companyId;

  if (req.method === 'GET') {
    const view = String(q.view || 'balances').trim().toLowerCase();
    const limitParsed = parsePageLimit(q.limit);
    if (!limitParsed.ok) return sendJson(res, 400, { error: limitParsed.error });
    const cursorParsed = validateCursorId(q.cursor);
    if (!cursorParsed.ok) return sendJson(res, 400, { error: cursorParsed.error });

    const pageSize = limitParsed.value;
    const cursorId = cursorParsed.value;

    if (view === 'balances') {
      const search = String(q.search || '').trim().toLowerCase();
      const department = String(q.department || '').trim();
      const statusFilter = String(q.status || '').trim();

      const empCol = db.collection(`companies/${companyId}/employees`);
      const matchedEmployees: Array<{ docId: string; id: string; data: EmployeeDirectoryItem }> = [];
      let scanCursor = cursorId;
      let exhausted = false;
      let scannedChunks = 0;
      const MAX_CHUNKS = 8;

      while (matchedEmployees.length < pageSize + 1 && !exhausted && scannedChunks < MAX_CHUNKS) {
        scannedChunks += 1;
        let empQuery = empCol.orderBy(FieldPath.documentId()).limit(MAX_PAGE_SIZE);
        if (scanCursor) {
          empQuery = empQuery.startAfter(scanCursor);
        }
        const snap = await empQuery.get();
        if (snap.empty) {
          exhausted = true;
          break;
        }
        for (const doc of snap.docs) {
          scanCursor = doc.id;
          const emp = doc.data() as EmployeeDirectoryItem;
          const empId = String(emp.employeeId || doc.id);
          if (statusFilter && statusFilter !== 'All' && String(emp.status || 'Active') !== statusFilter) {
            continue;
          }
          if (department && department !== 'All' && String(emp.department || '') !== department) {
            continue;
          }
          if (search) {
            const hay = `${empId} ${emp.fullName || ''} ${emp.department || ''}`.toLowerCase();
            if (!hay.includes(search)) continue;
          }
          matchedEmployees.push({ docId: doc.id, id: empId, data: emp });
          if (matchedEmployees.length >= pageSize + 1) break;
        }
        if (snap.docs.length < MAX_PAGE_SIZE) {
          exhausted = true;
        }
      }

      const hasMore = matchedEmployees.length > pageSize || (!exhausted && scannedChunks >= MAX_CHUNKS);
      const pageEmployees = matchedEmployees.slice(0, pageSize);
      const nextCursor =
        matchedEmployees.length > pageSize
          ? pageEmployees[pageEmployees.length - 1].docId
          : hasMore
            ? scanCursor
            : null;

      let balanceDocs: FirebaseFirestore.DocumentSnapshot[] = [];
      if (pageEmployees.length > 0) {
        const refs = pageEmployees.map((e) => db.doc(`companies/${companyId}/leave_balances/${e.id}`));
        balanceDocs = await db.getAll(...refs);
      }

      const items = pageEmployees.map((e, idx) => {
        const balData = balanceDocs[idx]?.exists ? (balanceDocs[idx].data() as Record<string, any>) : null;
        return {
          employeeId: e.id,
          fullName: String(e.data.fullName || e.id),
          department: String(e.data.department || 'General'),
          designation: String(e.data.designation || ''),
          status: String(e.data.status || 'Active'),
          role: String(e.data.role || 'employee'),
          balances: balData
            ? {
                casualLeave: balData.casualLeave || { available: 0, total: 0, used: 0 },
                sickLeave: balData.sickLeave || { available: 0, total: 0, used: 0 },
                earnedLeave: balData.earnedLeave || { available: 0, total: 0, used: 0 },
                permissionsRemaining: Number(balData.permissionsRemaining ?? 0),
                permissionsTotal: Number(balData.permissionsTotal ?? 0),
                unpaidLeaveUsed: Number(balData.unpaidLeaveUsed ?? 0),
                categories: balData.categories || {},
                activePolicyVersionId: balData.activePolicyVersionId || null,
                leaveYearKey: balData.leaveYearKey || null,
                updatedAt: balData.updatedAt || null,
              }
            : null,
        };
      });

      return sendJson(res, 200, {
        success: true,
        view: 'balances',
        items,
        hasMore,
        nextCursor,
      });
    }

    if (view === 'ledger') {
      const employeeIdFilter = String(q.employeeId || '').trim();
      const categoryFilter = String(q.categoryCode || '').trim().toUpperCase();
      const txTypeFilter = String(q.txType || '').trim();
      const fromDate = String(q.fromDate || '').trim();
      const toDate = String(q.toDate || '').trim();

      if (fromDate && !ISO_DATE_REGEX.test(fromDate)) {
        return sendJson(res, 400, { error: 'Invalid fromDate format. Expected YYYY-MM-DD.' });
      }
      if (toDate && !ISO_DATE_REGEX.test(toDate)) {
        return sendJson(res, 400, { error: 'Invalid toDate format. Expected YYYY-MM-DD.' });
      }
      if (fromDate && toDate && toDate < fromDate) {
        return sendJson(res, 400, { error: 'toDate cannot be earlier than fromDate.' });
      }

      const ledgerCol = db.collection(`companies/${companyId}/leave_ledger`);
      let cursorSnap: FirebaseFirestore.DocumentSnapshot | null = null;
      if (cursorId) {
        const snap = await ledgerCol.doc(cursorId).get();
        if (!snap.exists) {
          return sendJson(res, 400, { error: 'Pagination cursor document not found.' });
        }
        cursorSnap = snap;
      }

      const matchedEntries: Array<{ docId: string; entry: LeaveLedgerEntry }> = [];
      let lastScannedSnap: FirebaseFirestore.DocumentSnapshot | null = cursorSnap;
      let exhausted = false;
      let scannedChunks = 0;
      const MAX_CHUNKS = 8;

      while (matchedEntries.length < pageSize + 1 && !exhausted && scannedChunks < MAX_CHUNKS) {
        scannedChunks += 1;
        let query: FirebaseFirestore.Query = ledgerCol;
        if (employeeIdFilter && categoryFilter) {
          query = query
            .where('employeeId', '==', employeeIdFilter)
            .where('categoryCode', '==', categoryFilter)
            .orderBy('createdAt', 'desc');
        } else if (employeeIdFilter) {
          query = query.where('employeeId', '==', employeeIdFilter).orderBy('createdAt', 'desc');
        } else {
          query = query.orderBy('createdAt', 'desc');
        }
        if (lastScannedSnap) {
          query = query.startAfter(lastScannedSnap);
        }
        query = query.limit(MAX_PAGE_SIZE);

        const snap = await query.get();
        if (snap.empty) {
          exhausted = true;
          break;
        }
        for (const doc of snap.docs) {
          lastScannedSnap = doc;
          const entry = doc.data() as LeaveLedgerEntry;
          if (categoryFilter && String(entry.categoryCode || '').toUpperCase() !== categoryFilter) {
            continue;
          }
          if (txTypeFilter && String(entry.txType || '') !== txTypeFilter) {
            continue;
          }
          const entryDate = normalizeToIsoDateString(String(entry.createdAt || '').slice(0, 10));
          if (fromDate && entryDate && entryDate < fromDate) {
            continue;
          }
          if (toDate && entryDate && entryDate > toDate) {
            continue;
          }
          matchedEntries.push({ docId: doc.id, entry });
          if (matchedEntries.length >= pageSize + 1) break;
        }
        if (snap.docs.length < MAX_PAGE_SIZE) {
          exhausted = true;
        }
      }

      const hasMore = matchedEntries.length > pageSize || (!exhausted && scannedChunks >= MAX_CHUNKS);
      const pageItems = matchedEntries.slice(0, pageSize);
      const pageEntries = pageItems.map((m) => m.entry);
      const nextCursor =
        matchedEntries.length > pageSize
          ? pageItems[pageItems.length - 1].docId
          : hasMore
            ? lastScannedSnap?.id || null
            : null;

      return sendJson(res, 200, {
        success: true,
        view: 'ledger',
        entries: pageEntries,
        hasMore,
        nextCursor,
      });
    }

    return sendJson(res, 400, { error: `Unsupported view "${view}". Use "balances" or "ledger".` });
  }

  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }

  const action = String(b.action || '').trim();
  const actorLabel = `${String(caller.employeeDoc.fullName || caller.employeeId)} (${caller.employeeId})`;

  if (action === 'manual_adjustment') {
    const targetEmployeeId = String(b.employeeId || '').trim();
    const categoryCode = String(b.categoryCode || '').trim().toUpperCase();
    const adjustmentType = String(b.adjustmentType || '').trim() as LeaveLedgerTxType;
    const days = Number(b.days);
    const reason = String(b.reason || '').trim();
    const idempotencyKey = String(b.idempotencyKey || '').trim();

    if (!targetEmployeeId || !DOC_ID_REGEX.test(targetEmployeeId)) {
      return sendJson(res, 400, { error: 'Valid employeeId is required.' });
    }
    if (!categoryCode || !/^[A-Z0-9_-]{1,20}$/.test(categoryCode)) {
      return sendJson(res, 400, { error: 'Valid categoryCode is required.' });
    }
    if (adjustmentType !== 'MANUAL_ADJUSTMENT_ADD' && adjustmentType !== 'MANUAL_ADJUSTMENT_DEDUCT') {
      return sendJson(res, 400, {
        error: 'adjustmentType must be MANUAL_ADJUSTMENT_ADD or MANUAL_ADJUSTMENT_DEDUCT.',
      });
    }
    if (!isHalfDayIncrement(days)) {
      return sendJson(res, 400, {
        error: 'days must be a positive number in 0.5-day increments (max 365).',
      });
    }
    if (reason.length < 5) {
      return sendJson(res, 400, { error: 'Mandatory adjustment reason must be at least 5 characters.' });
    }
    if (!idempotencyKey || !IDEMPOTENCY_KEY_REGEX.test(idempotencyKey)) {
      return sendJson(res, 400, {
        error: 'Valid idempotencyKey (3-64 alphanumeric/_/- characters) is required.',
      });
    }

    // Mandatory server-side self-adjustment prohibition
    if (caller.employeeId.trim().toUpperCase() === targetEmployeeId.toUpperCase()) {
      return sendJson(res, 403, {
        error: 'Forbidden: Company Admins cannot manually adjust their own leave balance.',
      });
    }

    const txId = `MADJ_${targetEmployeeId}_${categoryCode}_${idempotencyKey}`;
    const ownerExecId = `madj_${crypto.randomUUID()}`;
    const lockRes = await acquireCompanyLeaveLock(db, {
      companyId,
      runId: txId,
      ownerExecId,
      operationType: 'leave_manual_adjustment',
      lockTtlMs: LOCK_TTL_MS,
    });
    if (!lockRes.acquired) {
      return sendJson(res, 409, {
        error: `Company leave ledger is locked by active operation (${lockRes.activeOperationType || 'unknown'}). Please retry shortly.`,
      });
    }

    try {
      const tenantTz = await resolveTenantAuthoritativeTimezone(db, companyId);
      const companyToday = getCompanyNowParts(tenantTz).dateStr;
      const nowIso = new Date().toISOString();

      const outcome = await db.runTransaction(async (tx) => {
        const empRef = db.doc(`companies/${companyId}/employees/${targetEmployeeId}`);
        const ledgerRef = db.doc(`companies/${companyId}/leave_ledger/${txId}`);
        const balRef = db.doc(`companies/${companyId}/leave_balances/${targetEmployeeId}`);
        const catLedgerQuery = db
          .collection(`companies/${companyId}/leave_ledger`)
          .where('employeeId', '==', targetEmployeeId)
          .where('categoryCode', '==', categoryCode);

        // Strict read-before-write ordering
        const [lockOwned, empSnap, policy, existingSnap, balSnap, catLedgerSnap] = await Promise.all([
          verifyCompanyLeaveLockOwner(tx, db, companyId, ownerExecId),
          tx.get(empRef),
          loadEffectiveLeavePolicyInTx(tx, db, companyId, companyToday),
          tx.get(ledgerRef),
          tx.get(balRef),
          tx.get(catLedgerQuery),
        ]);

        if (!lockOwned) {
          const err: any = new Error('Company leave lock expired or was superseded during transaction.');
          err.statusCode = 409;
          throw err;
        }
        if (existingSnap.exists) {
          const err: any = new Error(`Duplicate manual adjustment blocked (idempotency key already used: ${txId}).`);
          err.statusCode = 409;
          throw err;
        }
        if (!empSnap.exists) {
          const err: any = new Error(`Employee "${targetEmployeeId}" not found in company.`);
          err.statusCode = 404;
          throw err;
        }
        const empData = empSnap.data() as EmployeeDirectoryItem;
        if (String(empData.status || 'Active') !== 'Active') {
          const err: any = new Error(`Cannot adjust leave balance for inactive employee "${targetEmployeeId}".`);
          err.statusCode = 400;
          throw err;
        }
        if (!policy) {
          const err: any = new Error('No active leave policy is configured for this company.');
          err.statusCode = 400;
          throw err;
        }

        const catConfig = (policy.categories || []).find(
          (c) => c.enabled && String(c.code || '').trim().toUpperCase() === categoryCode
        );
        if (!catConfig) {
          const err: any = new Error(`Leave category "${categoryCode}" is not enabled in the active leave policy.`);
          err.statusCode = 400;
          throw err;
        }
        if (!catConfig.isPaid) {
          const err: any = new Error(`Manual balance adjustments are only supported for paid leave categories ("${categoryCode}" is unpaid).`);
          err.statusCode = 400;
          throw err;
        }

        const priorEntries = catLedgerSnap.docs.map((d) => d.data() as LeaveLedgerEntry);
        const beforeReconciled = reconcileLeaveCategoryBalance({
          categoryCode,
          categoryName: catConfig.name,
          annualEntitlement: Number(catConfig.annualEntitlement || 0),
          entries: priorEntries,
        });

        const signedDelta = adjustmentType === 'MANUAL_ADJUSTMENT_ADD' ? days : -days;
        const leaveYearKey = computeLeaveYearBounds(
          policy.leaveYearType,
          policy.leaveYearStartMonth,
          policy.leaveYearStartDay,
          companyToday
        ).leaveYearKey;

        const entry: LeaveLedgerEntry = {
          id: txId,
          companyId,
          employeeId: targetEmployeeId,
          categoryCode,
          leaveYearKey,
          periodKey: `MANUAL_ADJ_${companyToday.slice(0, 7)}`,
          txType: adjustmentType,
          daysDelta: signedDelta,
          reservedDelta: 0,
          policyVersionId: policy.activeVersionId,
          referenceId: idempotencyKey,
          reason,
          createdAt: nowIso,
          actorId: caller.employeeId,
        };

        const afterReconciled = reconcileLeaveCategoryBalance({
          categoryCode,
          categoryName: catConfig.name,
          annualEntitlement: Number(catConfig.annualEntitlement || 0),
          entries: [...priorEntries, entry],
        });

        // Strict non-negative balance protection
        if (afterReconciled.available < 0) {
          const err: any = new Error(
            `Adjustment would result in a negative available balance (${afterReconciled.available} days; current available: ${beforeReconciled.available}).`
          );
          err.statusCode = 400;
          throw err;
        }

        // Strict maxBalance enforcement (confirmed L5-B.1 decision)
        if (
          adjustmentType === 'MANUAL_ADJUSTMENT_ADD' &&
          typeof catConfig.maxBalance === 'number' &&
          Number.isFinite(catConfig.maxBalance) &&
          catConfig.maxBalance >= 0 &&
          afterReconciled.available > catConfig.maxBalance
        ) {
          const err: any = new Error(
            `Adjustment exceeds configured maxBalance (${catConfig.maxBalance} days) for ${catConfig.name} (${categoryCode}). Resulting available balance would be ${afterReconciled.available}.`
          );
          err.statusCode = 400;
          throw err;
        }

        const existingBal = (balSnap.exists ? balSnap.data() : {}) || {};
        const nextCategories = {
          ...(existingBal.categories || {}),
          [categoryCode]: {
            ...afterReconciled,
            activePolicyVersionId: policy.activeVersionId,
            leaveYearKey,
          },
        };

        tx.create(ledgerRef, stripUndefined(entry));
        tx.set(
          balRef,
          {
            ...existingBal,
            companyId,
            employeeId: targetEmployeeId,
            ...buildLegacyPatch(categoryCode, afterReconciled),
            categories: nextCategories,
            activePolicyVersionId: policy.activeVersionId,
            leaveYearKey,
            updatedAt: nowIso,
          },
          { merge: true }
        );

        appendAuditLogInTx(tx, db, {
          companyId,
          actorEmployeeId: caller.employeeId,
          actorRole: 'admin',
          action: 'LEAVE_MANUAL_ADJUSTMENT_POSTED',
          targetType: 'leave_ledger',
          targetId: txId,
          ipAddress: getClientIp(req),
          before: {
            employeeId: targetEmployeeId,
            categoryCode,
            available: beforeReconciled.available,
            creditedTotal: beforeReconciled.creditedTotal,
          },
          after: {
            employeeId: targetEmployeeId,
            categoryCode,
            adjustmentType,
            daysDelta: signedDelta,
            available: afterReconciled.available,
            creditedTotal: afterReconciled.creditedTotal,
            reason,
            idempotencyKey,
            actorLabel,
          },
        });

        return { entry, beforeAvailable: beforeReconciled.available, afterAvailable: afterReconciled.available };
      });

      return sendJson(res, 200, { success: true, ...outcome });
    } catch (err: any) {
      return sendJson(res, err?.statusCode || 500, {
        error: err?.message || 'Failed to post manual leave balance adjustment.',
      });
    } finally {
      await releaseCompanyLeaveLock(db, companyId, ownerExecId);
    }
  }

  if (action === 'reverse_manual_adjustment') {
    const originalTxId = String(b.originalTxId || '').trim();
    const reason = String(b.reason || '').trim();

    if (!originalTxId || !DOC_ID_REGEX.test(originalTxId)) {
      return sendJson(res, 400, { error: 'Valid originalTxId is required.' });
    }
    if (originalTxId.startsWith('MADJ_REV_')) {
      return sendJson(res, 400, { error: 'Cannot reverse a reversal transaction.' });
    }
    if (reason.length < 5) {
      return sendJson(res, 400, { error: 'Mandatory reversal reason must be at least 5 characters.' });
    }

    const revTxId = `MADJ_REV_${originalTxId}`;
    const ownerExecId = `madj_rev_${crypto.randomUUID()}`;
    const lockRes = await acquireCompanyLeaveLock(db, {
      companyId,
      runId: revTxId,
      ownerExecId,
      operationType: 'leave_manual_adjustment',
      lockTtlMs: LOCK_TTL_MS,
    });
    if (!lockRes.acquired) {
      return sendJson(res, 409, {
        error: `Company leave ledger is locked by active operation (${lockRes.activeOperationType || 'unknown'}). Please retry shortly.`,
      });
    }

    try {
      const tenantTz = await resolveTenantAuthoritativeTimezone(db, companyId);
      const companyToday = getCompanyNowParts(tenantTz).dateStr;
      const nowIso = new Date().toISOString();

      const outcome = await db.runTransaction(async (tx) => {
        const origRef = db.doc(`companies/${companyId}/leave_ledger/${originalTxId}`);
        const revRef = db.doc(`companies/${companyId}/leave_ledger/${revTxId}`);

        // Read lock + original + reversal first
        const [lockOwned, origSnap, revSnap, policy] = await Promise.all([
          verifyCompanyLeaveLockOwner(tx, db, companyId, ownerExecId),
          tx.get(origRef),
          tx.get(revRef),
          loadEffectiveLeavePolicyInTx(tx, db, companyId, companyToday),
        ]);

        if (!lockOwned) {
          const err: any = new Error('Company leave lock expired or was superseded during transaction.');
          err.statusCode = 409;
          throw err;
        }
        if (!origSnap.exists) {
          const err: any = new Error(`Original manual adjustment "${originalTxId}" not found.`);
          err.statusCode = 404;
          throw err;
        }
        if (revSnap.exists) {
          const err: any = new Error(`Manual adjustment "${originalTxId}" has already been reversed (${revTxId}).`);
          err.statusCode = 409;
          throw err;
        }

        const orig = origSnap.data() as LeaveLedgerEntry;
        if (orig.companyId !== companyId) {
          const err: any = new Error('Forbidden: cross-company reversal denied.');
          err.statusCode = 403;
          throw err;
        }
        if (orig.txType !== 'MANUAL_ADJUSTMENT_ADD' && orig.txType !== 'MANUAL_ADJUSTMENT_DEDUCT') {
          const err: any = new Error(`Transaction "${originalTxId}" is not a manual adjustment (${orig.txType}).`);
          err.statusCode = 400;
          throw err;
        }
        if (caller.employeeId.trim().toUpperCase() === String(orig.employeeId || '').trim().toUpperCase()) {
          const err: any = new Error('Forbidden: Company Admins cannot reverse manual adjustments on their own leave balance.');
          err.statusCode = 403;
          throw err;
        }

        const balRef = db.doc(`companies/${companyId}/leave_balances/${orig.employeeId}`);
        const catLedgerQuery = db
          .collection(`companies/${companyId}/leave_ledger`)
          .where('employeeId', '==', orig.employeeId)
          .where('categoryCode', '==', orig.categoryCode);

        // Complete all reads before any writes
        const [balSnap, catLedgerSnap] = await Promise.all([tx.get(balRef), tx.get(catLedgerQuery)]);

        const catConfig = (policy?.categories || []).find(
          (c) => String(c.code || '').trim().toUpperCase() === String(orig.categoryCode || '').toUpperCase()
        );
        const categoryName = catConfig?.name || orig.categoryCode;
        const annualEntitlement = Number(catConfig?.annualEntitlement || 0);

        const priorEntries = catLedgerSnap.docs.map((d) => d.data() as LeaveLedgerEntry);
        const beforeReconciled = reconcileLeaveCategoryBalance({
          categoryCode: orig.categoryCode,
          categoryName,
          annualEntitlement,
          entries: priorEntries,
        });

        const origAbsDays = Math.abs(Number(orig.daysDelta || 0));
        const compensatingType: LeaveLedgerTxType =
          orig.txType === 'MANUAL_ADJUSTMENT_ADD'
            ? 'MANUAL_ADJUSTMENT_DEDUCT'
            : 'MANUAL_ADJUSTMENT_ADD';
        const compensatingDelta =
          compensatingType === 'MANUAL_ADJUSTMENT_ADD' ? origAbsDays : -origAbsDays;

        const revEntry: LeaveLedgerEntry = {
          id: revTxId,
          companyId,
          employeeId: orig.employeeId,
          categoryCode: orig.categoryCode,
          leaveYearKey: orig.leaveYearKey,
          periodKey: `MANUAL_ADJ_${companyToday.slice(0, 7)}`,
          txType: compensatingType,
          daysDelta: compensatingDelta,
          reservedDelta: 0,
          policyVersionId: policy?.activeVersionId || orig.policyVersionId,
          referenceId: originalTxId,
          reason: `Reversal of ${originalTxId}: ${reason}`,
          createdAt: nowIso,
          actorId: caller.employeeId,
        };

        const afterReconciled = reconcileLeaveCategoryBalance({
          categoryCode: orig.categoryCode,
          categoryName,
          annualEntitlement,
          entries: [...priorEntries, revEntry],
        });

        if (afterReconciled.available < 0) {
          const err: any = new Error(
            `Cannot reverse "${originalTxId}": reversing would drop available balance below 0 (${afterReconciled.available} days).`
          );
          err.statusCode = 400;
          throw err;
        }
        if (
          compensatingType === 'MANUAL_ADJUSTMENT_ADD' &&
          typeof catConfig?.maxBalance === 'number' &&
          Number.isFinite(catConfig.maxBalance) &&
          catConfig.maxBalance >= 0 &&
          afterReconciled.available > catConfig.maxBalance
        ) {
          const err: any = new Error(
            `Cannot reverse "${originalTxId}": resulting available balance (${afterReconciled.available}) exceeds maxBalance (${catConfig.maxBalance}).`
          );
          err.statusCode = 400;
          throw err;
        }

        const existingBal = (balSnap.exists ? balSnap.data() : {}) || {};
        const nextCategories = {
          ...(existingBal.categories || {}),
          [orig.categoryCode]: {
            ...afterReconciled,
            activePolicyVersionId: revEntry.policyVersionId,
            leaveYearKey: orig.leaveYearKey,
          },
        };

        tx.create(revRef, stripUndefined(revEntry));
        tx.set(
          balRef,
          {
            ...existingBal,
            companyId,
            employeeId: orig.employeeId,
            ...buildLegacyPatch(orig.categoryCode, afterReconciled),
            categories: nextCategories,
            updatedAt: nowIso,
          },
          { merge: true }
        );

        appendAuditLogInTx(tx, db, {
          companyId,
          actorEmployeeId: caller.employeeId,
          actorRole: 'admin',
          action: 'LEAVE_MANUAL_ADJUSTMENT_REVERSED',
          targetType: 'leave_ledger',
          targetId: revTxId,
          ipAddress: getClientIp(req),
          before: {
            originalTxId,
            employeeId: orig.employeeId,
            categoryCode: orig.categoryCode,
            available: beforeReconciled.available,
          },
          after: {
            reversalTxId: revTxId,
            originalTxId,
            compensatingType,
            daysDelta: compensatingDelta,
            available: afterReconciled.available,
            reason,
            actorLabel,
          },
        });

        return { entry: revEntry, beforeAvailable: beforeReconciled.available, afterAvailable: afterReconciled.available };
      });

      return sendJson(res, 200, { success: true, ...outcome });
    } catch (err: any) {
      return sendJson(res, err?.statusCode || 500, {
        error: err?.message || 'Failed to reverse manual leave adjustment.',
      });
    } finally {
      await releaseCompanyLeaveLock(db, companyId, ownerExecId);
    }
  }

  return sendJson(res, 400, {
    error: `Unsupported leave-admin-ops action "${action}".`,
  });
}
