import { getCompanyDateString } from './dateUtils';

export const DEFAULT_OPERATIONAL_ROLLING_DAYS = 62;

/**
 * Computes an ISO YYYY-MM-DD rolling-window start date anchored to the
 * company's configured timezone (not the browser's local OS timezone or fixed IST).
 */
export const getRollingStartDate = (
  timezone?: string,
  lookbackDays: number = DEFAULT_OPERATIONAL_ROLLING_DAYS,
  referenceDate: Date = new Date()
): string => {
  const companyToday = getCompanyDateString(timezone, referenceDate);
  const [y, m, d] = companyToday.split('-').map((n) => Number(n));
  const safeLookback = Math.max(0, Math.floor(Number.isFinite(lookbackDays) ? lookbackDays : DEFAULT_OPERATIONAL_ROLLING_DAYS));
  const anchorUtc = new Date(Date.UTC(y, m - 1, d));
  anchorUtc.setUTCDate(anchorUtc.getUTCDate() - safeLookback);
  return anchorUtc.toISOString().slice(0, 10);
};

export interface MergeByIdOptions<T> {
  companyId?: string;
  sortFn?: (a: T, b: T) => number;
}

/**
 * Deduplicates and merges multiple snapshot arrays by document ID while
 * optionally enforcing companyId tenant isolation and deterministic ordering.
 */
export const mergeQueryBucketsById = <T extends { id?: string; companyId?: string }>(
  buckets: Record<string, T[]>,
  options: MergeByIdOptions<T> = {}
): T[] => {
  const map = new Map<string, T>();
  const { companyId, sortFn } = options;

  for (const list of Object.values(buckets)) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || !item.id) continue;
      if (companyId && item.companyId && item.companyId !== companyId) {
        continue;
      }
      const existing = map.get(item.id);
      map.set(item.id, existing ? { ...existing, ...item } : item);
    }
  }

  const merged = Array.from(map.values());
  if (sortFn) {
    merged.sort(sortFn);
  }
  return merged;
};
