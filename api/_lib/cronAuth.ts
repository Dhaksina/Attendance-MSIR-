import crypto from 'node:crypto';
import type { VercelRequest } from '@vercel/node';

export type CronAuthReason =
  | 'ok'
  | 'missing_secret_config'
  | 'missing_header'
  | 'malformed_header'
  | 'invalid_secret';

export interface CronAuthResult {
  authorized: boolean;
  reason: CronAuthReason;
}

/**
 * Constant-time bearer-token verification for scheduled cron endpoints.
 * Hashes both expected and supplied secrets to fixed 32-byte SHA-256 digests
 * before calling crypto.timingSafeEqual, preventing length and timing leaks.
 * Never logs expected or supplied secret values.
 */
export function verifyCronAuthorization(req: Pick<VercelRequest, 'headers'>): CronAuthResult {
  const expected = String(process.env.CRON_SECRET || '').trim();
  if (!expected) {
    return { authorized: false, reason: 'missing_secret_config' };
  }

  const rawHeader = req?.headers?.authorization;
  const authHeader = typeof rawHeader === 'string' ? rawHeader.trim() : '';
  if (!authHeader) {
    return { authorized: false, reason: 'missing_header' };
  }

  if (!authHeader.startsWith('Bearer ')) {
    return { authorized: false, reason: 'malformed_header' };
  }

  const supplied = authHeader.slice(7).trim();
  if (!supplied) {
    return { authorized: false, reason: 'malformed_header' };
  }

  const expectedDigest = crypto.createHash('sha256').update(expected, 'utf8').digest();
  const suppliedDigest = crypto.createHash('sha256').update(supplied, 'utf8').digest();

  const match = crypto.timingSafeEqual(expectedDigest, suppliedDigest);
  return { authorized: match, reason: match ? 'ok' : 'invalid_secret' };
}
