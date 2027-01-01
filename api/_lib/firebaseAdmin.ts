import crypto from 'node:crypto';
import net from 'node:net';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { applicationDefault, cert, getApps, initializeApp, App } from 'firebase-admin/app';
import { Auth, getAuth } from 'firebase-admin/auth';
import { FieldValue, Firestore, getFirestore, Transaction } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';

export type VerifiedRole = 'admin' | 'manager' | 'employee';

export interface VerifiedCaller {
  uid: string;
  companyId: string;
  employeeId: string;
  role: VerifiedRole;
  employeeDoc: Record<string, any>;
}

export interface SuperAdminCaller {
  uid: string;
  superAdminId: string;
  role: 'super_admin';
  superAdminDoc: Record<string, any>;
}

let cachedApp: App | null = null;

function parseServiceAccountFromEnv(): Record<string, any> | null {
  const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (rawJson && rawJson.trim()) {
    const parsed = JSON.parse(rawJson);
    if (parsed.private_key && typeof parsed.private_key === 'string') {
      parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');
    }
    return parsed;
  }

  const projectId = process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY;

  if (projectId && clientEmail && privateKey) {
    return {
      projectId,
      clientEmail,
      privateKey: privateKey.replace(/\\n/g, '\n'),
    };
  }
  return null;
}

export function isEmulatorMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.FIRESTORE_EMULATOR_HOST || env.FIREBASE_AUTH_EMULATOR_HOST);
}

export function resolveAdminProjectId(
  env: NodeJS.ProcessEnv = process.env,
  serviceAccountProjectId?: string
): string {
  const emulator = isEmulatorMode(env);
  const candidates = emulator
    ? [serviceAccountProjectId, env.FIREBASE_PROJECT_ID, env.VITE_FIREBASE_PROJECT_ID, env.GCLOUD_PROJECT]
    : [serviceAccountProjectId, env.FIREBASE_PROJECT_ID, env.VITE_FIREBASE_PROJECT_ID];

  for (const candidate of candidates) {
    const trimmed = (candidate || '').trim();
    if (trimmed) return trimmed;
  }

  throw new Error(
    'Firebase Admin project ID is not configured. Set FIREBASE_PROJECT_ID (or FIREBASE_SERVICE_ACCOUNT_JSON).'
  );
}

export function getAdminApp(): App {
  if (cachedApp) return cachedApp;

  const existing = getApps();
  if (existing.length > 0) {
    cachedApp = existing[0];
    return cachedApp;
  }

  if (isEmulatorMode()) {
    const projectId = resolveAdminProjectId(process.env);
    cachedApp = initializeApp({ projectId });
    return cachedApp;
  }

  const sa = parseServiceAccountFromEnv();
  if (sa) {
    const projectId = resolveAdminProjectId(process.env, sa.project_id);
    cachedApp = initializeApp({
      credential: cert(sa),
      projectId,
    });
    return cachedApp;
  }

  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    const projectId = resolveAdminProjectId(process.env);
    cachedApp = initializeApp({
      credential: applicationDefault(),
      projectId,
    });
    return cachedApp;
  }

  throw new Error(
    'Firebase Admin credentials are not configured. Set FIREBASE_SERVICE_ACCOUNT_JSON and FIREBASE_PROJECT_ID in environment variables.'
  );
}

export function getAdminAuth(): Auth {
  return getAuth(getAdminApp());
}

export function getAdminDb(): Firestore {
  return getFirestore(getAdminApp());
}

export function getAdminStorageBucket() {
  const app = getAdminApp();
  const explicitBucket = (
    process.env.FIREBASE_STORAGE_BUCKET ||
    process.env.VITE_FIREBASE_STORAGE_BUCKET ||
    ''
  ).trim();
  if (explicitBucket) {
    return getStorage(app).bucket(explicitBucket);
  }
  const projectId = resolveAdminProjectId(process.env);
  return getStorage(app).bucket(`${projectId}.firebasestorage.app`);
}

export function normalizeCompanyCode(input: string): string {
  return (input || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
}

export function normalizeLoginId(input: string): string {
  const cleaned = (input || '').trim().toUpperCase();
  return cleaned === 'ADMIN' ? 'ADMIN' : cleaned;
}

export function normalizeOptionalEmployeeId(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const cleaned = input.trim().toUpperCase();
  return cleaned ? cleaned : null;
}

export function isValidIsoDate(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

export function authDirectoryDocId(companyId: string, loginId: string): string {
  return `${normalizeCompanyCode(companyId)}__${normalizeLoginId(loginId)}`;
}

export function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function normalizeCandidateIp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let candidate = raw.trim();
  if (!candidate || candidate.length > 64) return null;

  // Strip IPv6 bracket notation [::1]:port or IPv4 :port
  if (candidate.startsWith('[')) {
    const closeIdx = candidate.indexOf(']');
    if (closeIdx > 1) {
      candidate = candidate.slice(1, closeIdx);
    }
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/.test(candidate)) {
    candidate = candidate.split(':')[0];
  }

  if (candidate.toLowerCase().startsWith('::ffff:')) {
    candidate = candidate.slice(7);
  }

  return net.isIP(candidate) !== 0 ? candidate : null;
}

function isTrustedProxyIp(ip: string): boolean {
  const configured = (process.env.TRUSTED_PROXY_IPS || '')
    .split(',')
    .map((s) => normalizeCandidateIp(s))
    .filter((x): x is string => Boolean(x));
  if (configured.includes(ip)) return true;

  if (ip === '127.0.0.1' || ip === '::1') return true;
  if (ip.startsWith('127.')) return true;
  if (ip.startsWith('10.') || ip.startsWith('192.168.') || ip.startsWith('169.254.')) return true;

  const ipv4Parts = ip.split('.');
  if (ipv4Parts.length === 4) {
    const o1 = Number(ipv4Parts[0]);
    const o2 = Number(ipv4Parts[1]);
    if (o1 === 172 && o2 >= 16 && o2 <= 31) return true;
  }

  const lower = ip.toLowerCase();
  return lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80:');
}

/**
 * Extracts client IP safely using trusted-proxy right-to-left parsing so
 * client-supplied leftmost X-Forwarded-For values cannot spoof rate limits.
 */
export function getClientIp(req: VercelRequest): string {
  const socketIp = normalizeCandidateIp(req.socket?.remoteAddress);
  const isVercelEdge = process.env.VERCEL === '1';
  const proxyTrusted = isVercelEdge || !socketIp || isTrustedProxyIp(socketIp);

  if (!proxyTrusted && socketIp) {
    return socketIp;
  }

  if (isVercelEdge) {
    const vercelFwd = req.headers['x-vercel-forwarded-for'];
    const rawVercelIp = Array.isArray(vercelFwd) ? vercelFwd[0] : vercelFwd;
    const validVercelIp = normalizeCandidateIp(rawVercelIp);
    if (validVercelIp) return validVercelIp;
  }

  const fwd = req.headers['x-forwarded-for'];
  const fwdRaw = typeof fwd === 'string' ? fwd : Array.isArray(fwd) ? fwd.join(',') : '';
  if (fwdRaw) {
    const chain = fwdRaw
      .split(',')
      .map((part) => normalizeCandidateIp(part))
      .filter((x): x is string => Boolean(x));
    if (chain.length > 0) {
      // Walk right-to-left skipping known proxy hops so attacker-prepended leftmost values are ignored
      for (let i = chain.length - 1; i >= 0; i--) {
        if (!isTrustedProxyIp(chain[i])) {
          return chain[i];
        }
      }
      return chain[chain.length - 1];
    }
  }

  const realIpHeader = req.headers['x-real-ip'];
  const rawRealIp = Array.isArray(realIpHeader) ? realIpHeader[0] : realIpHeader;
  const validRealIp = normalizeCandidateIp(rawRealIp);
  if (validRealIp) return validRealIp;

  return socketIp || 'unknown';
}

export function sendJson(res: VercelResponse, status: number, body: unknown): void {
  res.status(status).setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.send(JSON.stringify(body));
}

export function getIdentityToolkitBaseUrl(): string {
  const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  if (authHost) {
    return `http://${authHost}/identitytoolkit.googleapis.com/v1`;
  }
  return 'https://identitytoolkit.googleapis.com/v1';
}

export function getFirebaseWebApiKey(): string {
  return (
    process.env.FIREBASE_WEB_API_KEY ||
    process.env.VITE_FIREBASE_API_KEY ||
    (isEmulatorMode() ? 'emulator-api-key' : '')
  );
}

/**
 * Verifies user password strictly on the server via Firebase Identity Toolkit REST API.
 * Never exposes internal synthetic email or password hashes to client browsers.
 */
export async function verifyPasswordWithFirebaseAuth(
  internalAuthEmail: string,
  password: string
): Promise<{ valid: boolean; uid?: string }> {
  const apiKey = getFirebaseWebApiKey();
  if (!apiKey) {
    throw new Error('FIREBASE_WEB_API_KEY is missing in server configuration.');
  }

  const endpoint = `${getIdentityToolkitBaseUrl()}/accounts:signInWithPassword?key=${encodeURIComponent(
    apiKey
  )}`;

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: internalAuthEmail,
      password,
      returnSecureToken: false,
    }),
  });

  if (!response.ok) {
    return { valid: false };
  }

  const data = (await response.json()) as { localId?: string };
  return { valid: Boolean(data.localId), uid: data.localId };
}

/**
 * Extracts & validates Firebase ID token with checkRevoked=true,
 * and cross-checks live Firestore employee document + active status.
 */
export async function requireVerifiedCaller(
  req: VercelRequest,
  allowedRoles?: VerifiedRole[]
): Promise<VerifiedCaller> {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    const err: any = new Error('Authentication required.');
    err.statusCode = 401;
    throw err;
  }

  const idToken = authHeader.slice('Bearer '.length).trim();
  const auth = getAdminAuth();
  const db = getAdminDb();

  let decoded: any;
  try {
    decoded = await auth.verifyIdToken(idToken, true);
  } catch {
    const err: any = new Error('Session expired or revoked. Please sign in again.');
    err.statusCode = 401;
    throw err;
  }

  const companyId = typeof decoded.companyId === 'string' ? decoded.companyId : '';
  const employeeId = typeof decoded.employeeId === 'string' ? decoded.employeeId : '';
  const role = decoded.role as VerifiedRole;

  if (!companyId || !employeeId || !['admin', 'manager', 'employee'].includes(role)) {
    const err: any = new Error('Account missing verified security claims.');
    err.statusCode = 403;
    throw err;
  }

  if (allowedRoles && !allowedRoles.includes(role)) {
    const err: any = new Error('Forbidden: insufficient role permissions.');
    err.statusCode = 403;
    throw err;
  }

  const [companySnap, empSnap] = await Promise.all([
    db.doc(`companies/${companyId}`).get(),
    db.doc(`companies/${companyId}/employees/${employeeId}`).get(),
  ]);
  if (companySnap.exists) {
    const compStatus = String(companySnap.data()?.status || 'Active');
    if (compStatus === 'Suspended') {
      const err: any = new Error('Company account is suspended. Please contact platform support.');
      err.statusCode = 403;
      throw err;
    }
    if (compStatus === 'Pending Payment' || compStatus === 'Expired') {
      const err: any = new Error(
        compStatus === 'Expired'
          ? 'Company onboarding payment deadline has expired. Operational HRMS access is disabled until payment is verified.'
          : 'Company subscription payment is pending verification. Only the Company Admin Billing Portal is accessible.'
      );
      err.statusCode = 403;
      throw err;
    }
  }
  if (!empSnap.exists) {
    const err: any = new Error('Employee profile no longer exists.');
    err.statusCode = 403;
    throw err;
  }

  const empData = empSnap.data() || {};
  if (empData.status === 'Inactive' || empData.authUid !== decoded.uid) {
    const err: any = new Error('Account is inactive or credentials mismatch.');
    err.statusCode = 403;
    throw err;
  }

  if (empData.role !== role) {
    const err: any = new Error('Security role mismatch; please re-authenticate.');
    err.statusCode = 403;
    throw err;
  }

  if (typeof empData.authVersion === 'number' && decoded.authVersion !== empData.authVersion) {
    const err: any = new Error('Session invalidated due to password or credential change. Please sign in again.');
    err.statusCode = 401;
    throw err;
  }

  return {
    uid: decoded.uid,
    companyId,
    employeeId,
    role,
    employeeDoc: empData,
  };
}

export async function requireSuperAdminCaller(req: VercelRequest): Promise<SuperAdminCaller> {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    const err: any = new Error('Authentication required.');
    err.statusCode = 401;
    throw err;
  }

  const idToken = authHeader.slice('Bearer '.length).trim();
  const auth = getAdminAuth();
  const db = getAdminDb();

  let decoded: any;
  try {
    decoded = await auth.verifyIdToken(idToken, true);
  } catch {
    const err: any = new Error('Session expired or revoked. Please sign in again.');
    err.statusCode = 401;
    throw err;
  }

  const role = decoded.role;
  const superAdminId = typeof decoded.superAdminId === 'string' ? decoded.superAdminId.trim() : '';

  if (role !== 'super_admin' || !superAdminId) {
    const err: any = new Error('Forbidden: Super Admin privileges required.');
    err.statusCode = 403;
    throw err;
  }

  const saSnap = await db.doc(`sys_super_admins/${superAdminId}`).get();
  if (!saSnap.exists) {
    const err: any = new Error('Super Admin profile no longer exists.');
    err.statusCode = 403;
    throw err;
  }

  const saData = saSnap.data() || {};
  if (saData.status !== 'Active' || saData.role !== 'super_admin' || saData.authUid !== decoded.uid) {
    const err: any = new Error('Super Admin account is inactive or credential mismatch.');
    err.statusCode = 403;
    throw err;
  }

  if (typeof saData.authVersion === 'number' && decoded.authVersion !== saData.authVersion) {
    const err: any = new Error('Session invalidated due to credential change. Please sign in again.');
    err.statusCode = 401;
    throw err;
  }

  return {
    uid: decoded.uid,
    superAdminId,
    role: 'super_admin',
    superAdminDoc: saData,
  };
}

const SENSITIVE_AUDIT_KEYS = new Set([
  'password',
  'temppassword',
  'initialpassword',
  'currentpassword',
  'newpassword',
  'internalauthemail',
  'passwordhash',
  'token',
  'idtoken',
  'customtoken',
  'refreshtoken',
  'secret',
  'privatekey',
]);

export function sanitizeAuditValue(value: unknown): any {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    return value
      .map((item) => sanitizeAuditValue(item))
      .filter((item) => item !== undefined);
  }
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === undefined) continue;
    if (SENSITIVE_AUDIT_KEYS.has(k.toLowerCase())) {
      out[k] = '[REDACTED]';
      continue;
    }
    const clean = sanitizeAuditValue(v);
    if (clean !== undefined) {
      out[k] = clean;
    }
  }
  return out;
}

export interface CompanyAuditLogInput {
  companyId: string;
  actorEmployeeId: string;
  actorRole: string;
  action: string;
  targetType: string;
  targetId: string;
  ipAddress?: string;
  before?: Record<string, any> | null;
  after?: Record<string, any> | null;
  details?: Record<string, any>;
}

function buildAuditDoc(id: string, params: CompanyAuditLogInput): Record<string, any> {
  const doc: Record<string, any> = {
    id,
    companyId: params.companyId,
    actorEmployeeId: params.actorEmployeeId,
    actorRole: params.actorRole,
    action: params.action,
    targetType: params.targetType,
    targetId: params.targetId,
    ipAddress: params.ipAddress || 'unknown',
    details: sanitizeAuditValue(params.details || {}) || {},
    createdAt: FieldValue.serverTimestamp(),
  };
  if (params.before !== undefined) {
    doc.before = params.before === null ? null : sanitizeAuditValue(params.before);
  }
  if (params.after !== undefined) {
    doc.after = params.after === null ? null : sanitizeAuditValue(params.after);
  }
  return doc;
}

export function appendAuditLogInTx(
  tx: Transaction,
  db: Firestore,
  params: CompanyAuditLogInput
): string {
  const logRef = db.collection(`companies/${params.companyId}/audit_logs`).doc();
  tx.create(logRef, buildAuditDoc(logRef.id, params));
  return logRef.id;
}

export async function writeCompanyAuditLog(params: CompanyAuditLogInput): Promise<void> {
  const db = getAdminDb();
  const logRef = db.collection(`companies/${params.companyId}/audit_logs`).doc();
  await logRef.set(buildAuditDoc(logRef.id, params));
}

export function isValidIanaTimeZone(tz: string | undefined | null): boolean {
  if (!tz || typeof tz !== 'string' || !tz.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz.trim() }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

export function getCompanyNowParts(
  timeZone: string = 'Asia/Kolkata',
  referenceNowMs?: number
): {
  dateStr: string;
  dayName: string;
  timeFormatted: string;
  minutesSinceMidnight: number;
  nowMs: number;
} {
  const nowMs =
    typeof referenceNowMs === 'number' && Number.isFinite(referenceNowMs)
      ? referenceNowMs
      : Date.now();
  const safeTz = isValidIanaTimeZone(timeZone) ? timeZone.trim() : 'Asia/Kolkata';
  if (safeTz === 'Asia/Kolkata') {
    const istDate = new Date(nowMs + 330 * 60 * 1000);
    const year = istDate.getUTCFullYear();
    const month = String(istDate.getUTCMonth() + 1).padStart(2, '0');
    const day = String(istDate.getUTCDate()).padStart(2, '0');
    const hours24 = istDate.getUTCHours();
    const mins = istDate.getUTCMinutes();
    const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const ampm = hours24 >= 12 ? 'PM' : 'AM';
    const hours12 = hours24 % 12 === 0 ? 12 : hours24 % 12;

    return {
      dateStr: `${year}-${month}-${day}`,
      dayName: dayNames[istDate.getUTCDay()],
      timeFormatted: `${String(hours12).padStart(2, '0')}:${String(mins).padStart(2, '0')} ${ampm}`,
      minutesSinceMidnight: hours24 * 60 + mins,
      nowMs,
    };
  }

  const now = new Date(nowMs);
  const partsMap: Record<string, string> = {};
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: safeTz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'long',
    hour12: false,
  });
  for (const part of fmt.formatToParts(now)) {
    if (part.type !== 'literal') partsMap[part.type] = part.value;
  }
  const hours24 = Number(partsMap.hour) === 24 ? 0 : Number(partsMap.hour);
  const mins = Number(partsMap.minute);
  const ampm = hours24 >= 12 ? 'PM' : 'AM';
  const hours12 = hours24 % 12 === 0 ? 12 : hours24 % 12;

  return {
    dateStr: `${partsMap.year}-${partsMap.month}-${partsMap.day}`,
    dayName: partsMap.weekday || 'Monday',
    timeFormatted: `${String(hours12).padStart(2, '0')}:${String(mins).padStart(2, '0')} ${ampm}`,
    minutesSinceMidnight: hours24 * 60 + mins,
    nowMs,
  };
}

export function getIstNowParts(): {
  dateStr: string;
  dayName: string;
  timeFormatted: string;
  minutesSinceMidnight: number;
  nowMs: number;
} {
  return getCompanyNowParts('Asia/Kolkata');
}

export function generateStrongTempPassword(length = 12): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const symbols = '@#$!%&*';
  const all = upper + lower + digits + symbols;
  const pick = (pool: string) => pool[crypto.randomInt(pool.length)];
  const chars = [pick(upper), pick(lower), pick(digits), pick(symbols)];
  while (chars.length < length) {
    chars.push(pick(all));
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

export interface EmployeeAuthLockHandle {
  companyId: string;
  employeeId: string;
  opId: string;
}

/**
 * Acquires a short-lived Firestore-backed mutual exclusion lock for an employee's
 * Auth + authVersion transitions so concurrent resets/status/role/password changes
 * execute strictly in sequence across serverless invocations.
 */
export async function acquireEmployeeAuthLock(
  db: Firestore,
  companyId: string,
  employeeId: string,
  action: string,
  options: { maxWaitMs?: number; ttlMs?: number } = {}
): Promise<EmployeeAuthLockHandle> {
  const normCompany = normalizeCompanyCode(companyId);
  const normEmp = normalizeLoginId(employeeId);
  const lockRef = db.doc(`sys_rate_limits/authlock_${sha256(`${normCompany}__${normEmp}`)}`);
  const opId = crypto.randomUUID();
  const maxWaitMs = options.maxWaitMs ?? 3000;
  const ttlMs = options.ttlMs ?? 15000;
  const deadline = Date.now() + maxWaitMs;
  let attempt = 0;

  while (true) {
    const nowMs = Date.now();
    const acquired = await db.runTransaction(async (tx) => {
      const snap = await tx.get(lockRef);
      const data = snap.data();
      if (snap.exists && Number(data?.expiresAtMs || 0) > nowMs) {
        return false;
      }
      tx.set(lockRef, {
        opId,
        action,
        companyId: normCompany,
        employeeId: normEmp,
        acquiredAtMs: nowMs,
        expiresAtMs: nowMs + ttlMs,
        updatedAt: FieldValue.serverTimestamp(),
      });
      return true;
    });

    if (acquired) {
      return { companyId: normCompany, employeeId: normEmp, opId };
    }

    if (Date.now() >= deadline) {
      const err: any = new Error(
        'Another credential or status operation is currently in progress for this employee. Please retry shortly.'
      );
      err.statusCode = 409;
      throw err;
    }

    attempt += 1;
    const delayMs = Math.min(180, 35 + attempt * 20 + crypto.randomInt(0, 25));
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}

export async function releaseEmployeeAuthLock(
  db: Firestore,
  handle: EmployeeAuthLockHandle | null | undefined
): Promise<void> {
  if (!handle) return;
  const lockRef = db.doc(
    `sys_rate_limits/authlock_${sha256(`${handle.companyId}__${handle.employeeId}`)}`
  );
  await db
    .runTransaction(async (tx) => {
      const snap = await tx.get(lockRef);
      if (snap.exists && snap.data()?.opId === handle.opId) {
        tx.delete(lockRef);
      }
    })
    .catch((err) => {
      console.error('Failed to release employee auth lock:', {
        companyId: handle.companyId,
        employeeId: handle.employeeId,
        message: err?.message,
      });
    });
}

export async function withEmployeeAuthLock<T>(
  db: Firestore,
  companyId: string,
  employeeId: string,
  action: string,
  fn: () => Promise<T>,
  options?: { maxWaitMs?: number; ttlMs?: number }
): Promise<T> {
  const handle = await acquireEmployeeAuthLock(db, companyId, employeeId, action, options);
  try {
    return await fn();
  } finally {
    await releaseEmployeeAuthLock(db, handle);
  }
}
