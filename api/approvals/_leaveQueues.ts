import type { VercelRequest, VercelResponse } from '@vercel/node';
import { FieldPath } from 'firebase-admin/firestore';
import {
  getAdminDb,
  normalizeOptionalEmployeeId,
  requireVerifiedCaller,
  sendJson,
} from '../_lib/firebaseAdmin.js';
import { LeaveRequest } from '../../src/types/index.js';

const MAX_PAGE_SIZE = 50;
const DEFAULT_PAGE_SIZE = 25;
const MAX_CHUNKS = 20;
const DOC_ID_REGEX = /^[A-Za-z0-9_-]{1,128}$/;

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

/**
 * Option A bounded server-side approval & pending cancellation queue.
 * Routed via existing GET /api/approvals/action?op=leave-queues.
 *
 * - Supports pending cancellations regardless of original leave age (including >62 days old).
 * - Uses single-field queries only (zero new Firestore composite indexes required).
 * - Authorizes Manager callers dynamically against live employee.managerEmployeeId (never stale doc fields)
 *   and excludes self-approval items for both Manager and Company Admin.
 * - Rejects Employee, Super Admin, unauthenticated, and cross-tenant callers.
 */
export async function handleLeaveQueuesRequest(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') {
    return sendJson(res, 405, { error: 'Method not allowed. Leave queues endpoint is GET-only.' });
  }

  let caller;
  try {
    caller = await requireVerifiedCaller(req, ['admin', 'manager']);
  } catch (err: any) {
    return sendJson(res, err?.statusCode || 401, {
      error: err?.message || 'Forbidden: Manager or Company Admin access required.',
    });
  }

  const q = (req.query || {}) as Record<string, any>;
  const reqCompanyId = String(q.companyId || '').trim();
  if (reqCompanyId && reqCompanyId !== caller.companyId) {
    return sendJson(res, 403, { error: 'Forbidden: cross-company queue access denied.' });
  }

  const view = String(q.view || 'pending_cancellations').trim().toLowerCase();
  if (view !== 'pending_cancellations' && view !== 'pending_leaves') {
    return sendJson(res, 400, {
      error: `Unsupported queue view "${view}". Use "pending_cancellations" or "pending_leaves".`,
    });
  }

  const limitParsed = parsePageLimit(q.limit);
  if (!limitParsed.ok) return sendJson(res, 400, { error: limitParsed.error });
  const pageSize = limitParsed.value;

  const cursorId = String(q.cursor || '').trim();
  if (cursorId && (!DOC_ID_REGEX.test(cursorId) || cursorId.includes('..'))) {
    return sendJson(res, 400, { error: 'Invalid pagination cursor.' });
  }

  const db = getAdminDb();
  const companyId = caller.companyId;
  const leaveCol = db.collection(`companies/${companyId}/leave_requests`);

  let cursorSnap: FirebaseFirestore.DocumentSnapshot | null = null;
  if (cursorId) {
    const snap = await leaveCol.doc(cursorId).get();
    if (!snap.exists) {
      return sendJson(res, 400, { error: 'Pagination cursor document not found.' });
    }
    const cData = (snap.data() || {}) as Record<string, any>;
    if (cData.companyId && cData.companyId !== companyId) {
      return sendJson(res, 403, { error: 'Forbidden: pagination cursor outside tenant scope.' });
    }
    cursorSnap = snap;
  }

  // For Manager callers, resolve live assigned team IDs via indexed equality query on normalized managerEmployeeId
  let liveTeamIds: Set<string> | null = null;
  if (caller.role === 'manager') {
    const normMgrId = normalizeOptionalEmployeeId(caller.employeeId);
    if (!normMgrId) {
      return sendJson(res, 200, {
        success: true,
        view,
        items: [],
        hasMore: false,
        scanPending: false,
        nextCursor: null,
      });
    }
    const empSnap = await db
      .collection(`companies/${companyId}/employees`)
      .where('managerEmployeeId', '==', normMgrId)
      .select('employeeId')
      .get();
    liveTeamIds = new Set<string>();
    for (const d of empSnap.docs) {
      const empData = d.data() || {};
      const eid = String(empData.employeeId || d.id).trim().toUpperCase();
      if (eid) liveTeamIds.add(eid);
    }
    if (liveTeamIds.size === 0) {
      return sendJson(res, 200, {
        success: true,
        view,
        items: [],
        hasMore: false,
        scanPending: false,
        nextCursor: null,
      });
    }
  }

  const callerEmpUpper = caller.employeeId.trim().toUpperCase();
  const matched: Array<{ docId: string; item: LeaveRequest }> = [];
  let lastScannedSnap: FirebaseFirestore.DocumentSnapshot | null = cursorSnap;
  let exhausted = false;
  let scannedChunks = 0;

  while (matched.length < pageSize + 1 && !exhausted && scannedChunks < MAX_CHUNKS) {
    scannedChunks += 1;
    // Single-field equality + documentId ordering requires zero composite indexes
    let query: FirebaseFirestore.Query =
      view === 'pending_cancellations'
        ? leaveCol.where('cancellationStatus', '==', 'Pending').orderBy(FieldPath.documentId())
        : leaveCol.where('status', '==', 'Pending').orderBy(FieldPath.documentId());

    if (lastScannedSnap) {
      query = query.startAfter(lastScannedSnap);
    }

    const snap = await query.limit(MAX_PAGE_SIZE).get();
    if (snap.empty) {
      exhausted = true;
      break;
    }

    for (const doc of snap.docs) {
      lastScannedSnap = doc;
      const data = doc.data() as LeaveRequest;
      const empUpper = String(data.employeeId || '').trim().toUpperCase();

      // Exclude self-approval items
      if (!empUpper || empUpper === callerEmpUpper) continue;

      if (view === 'pending_cancellations') {
        if (data.status !== 'Approved' || data.cancellationStatus !== 'Pending') continue;
      } else {
        if (data.status !== 'Pending') continue;
      }

      if (caller.role === 'manager' && liveTeamIds && !liveTeamIds.has(empUpper)) {
        continue;
      }

      matched.push({ docId: doc.id, item: { ...data, id: data.id || doc.id } });
      if (matched.length >= pageSize + 1) break;
    }

    if (snap.docs.length < MAX_PAGE_SIZE) {
      exhausted = true;
    }
  }

  const hasMore = matched.length > pageSize;
  const scanPending = !hasMore && !exhausted;
  const pageMatched = matched.slice(0, pageSize);
  const items = pageMatched.map((m) => m.item);
  const nextCursor = hasMore
    ? pageMatched[pageMatched.length - 1].docId
    : scanPending
      ? lastScannedSnap?.id || null
      : null;

  return sendJson(res, 200, {
    success: true,
    view,
    items,
    hasMore,
    scanPending,
    nextCursor,
  });
}
