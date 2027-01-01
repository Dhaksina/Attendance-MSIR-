export type PunchActionKind = 'check-in' | 'check-out';

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;

export function isValidPunchIdempotencyKey(key: unknown): key is string {
  return typeof key === 'string' && IDEMPOTENCY_KEY_RE.test(key);
}

export function generatePunchIdempotencyKey(action: PunchActionKind): string {
  const prefix = action === 'check-in' ? 'ci' : 'co';
  const ts = Date.now().toString(36);
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
      : `${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 10)}`;
  const key = `${prefix}_${ts}_${rand}`.slice(0, 64);
  return IDEMPOTENCY_KEY_RE.test(key) ? key : `${prefix}_${Date.now()}_fallback`;
}

/**
 * Definitive 4xx rejections (excluding 408 Request Timeout) mean the server
 * decisively rejected the request and did not commit the punch.
 * Network errors (no status), 408, and 5xx are ambiguous and must reuse the key.
 */
export function isDefinitivePunchRejection(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 408;
}

export interface PunchAttemptCoordinator {
  beginAttempt: (
    action: PunchActionKind,
    shiftId?: string
  ) => { allowed: true; idempotencyKey: string } | { allowed: false };
  completeSuccess: () => void;
  completeFailure: (err: unknown, apiWasCalled?: boolean) => void;
  getPendingKey: () => string | null;
  isInFlight: () => boolean;
}

export function createPunchAttemptCoordinator(): PunchAttemptCoordinator {
  let inFlight = false;
  let pendingAttempt: { action: PunchActionKind; shiftKey: string; key: string } | null = null;

  return {
    beginAttempt(action, shiftId) {
      if (inFlight) {
        return { allowed: false };
      }
      inFlight = true;
      const shiftKey = String(shiftId || '').trim();
      if (pendingAttempt && pendingAttempt.action === action && pendingAttempt.shiftKey === shiftKey) {
        return { allowed: true, idempotencyKey: pendingAttempt.key };
      }
      const key = generatePunchIdempotencyKey(action);
      pendingAttempt = { action, shiftKey, key };
      return { allowed: true, idempotencyKey: key };
    },
    completeSuccess() {
      pendingAttempt = null;
      inFlight = false;
    },
    completeFailure(err, apiWasCalled = true) {
      inFlight = false;
      if (!apiWasCalled || isDefinitivePunchRejection(err)) {
        pendingAttempt = null;
      }
    },
    getPendingKey() {
      return pendingAttempt?.key ?? null;
    },
    isInFlight() {
      return inFlight;
    },
  };
}
