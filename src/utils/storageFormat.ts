import { StorageWarningLevel } from '../services/authApi';

export function formatStorageBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(2)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

export function getStorageWarningMeta(level: StorageWarningLevel): {
  label: string;
  barClass: string;
  badgeClass: string;
  bannerClass: string;
  message: string | null;
} {
  switch (level) {
    case 'blocked_100':
      return {
        label: '100% Full — Uploads Blocked',
        barClass: 'bg-red-600',
        badgeClass: 'bg-red-50 text-red-700 border-red-200',
        bannerClass: 'bg-red-50 border-red-200 text-red-800',
        message: 'Storage quota is 100% full. New uploads are blocked until additional storage is allocated.',
      };
    case 'warning_90':
      return {
        label: '90%+ Critical',
        barClass: 'bg-red-500',
        badgeClass: 'bg-red-50 text-red-700 border-red-200',
        bannerClass: 'bg-red-50 border-red-200 text-red-800',
        message: 'Storage usage has exceeded 90% of your allocated quota. Request additional storage soon to avoid upload blocks.',
      };
    case 'warning_80':
      return {
        label: '80%+ Warning',
        barClass: 'bg-amber-500',
        badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
        bannerClass: 'bg-amber-50 border-amber-200 text-amber-900',
        message: 'Storage usage has reached 80% of your allocated quota.',
      };
    default:
      return {
        label: 'Healthy',
        barClass: 'bg-emerald-600',
        badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200',
        bannerClass: 'bg-emerald-50 border-emerald-200 text-emerald-800',
        message: null,
      };
  }
}
