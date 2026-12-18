import type { PageId, UserRole } from '../types';

const VALID_PAGES = new Set<PageId>([
  'dashboard',
  'attendance',
  'attendance-history',
  'leave',
  'profile',
  'notifications',
  'admin-dashboard',
  'admin-approvals',
  'employee-management',
  'manager-dashboard',
  'manager-approvals',
  'manager-team',
  'monthly-reports',
  'reports',
  'settings',
  'claims',
  'manager-claims',
  'admin-claims',
  'claims-settings',
  'super-admin-dashboard',
]);

const ROLE_ALLOWED_PAGES: Record<UserRole, Set<PageId>> = {
  super_admin: new Set<PageId>(['super-admin-dashboard', 'notifications']),
  admin: new Set<PageId>([
    'admin-dashboard',
    'admin-approvals',
    'employee-management',
    'reports',
    'monthly-reports',
    'settings',
    'admin-claims',
    'claims-settings',
    'profile',
    'notifications',
  ]),
  manager: new Set<PageId>([
    'manager-dashboard',
    'manager-approvals',
    'manager-team',
    'attendance',
    'attendance-history',
    'leave',
    'claims',
    'manager-claims',
    'reports',
    'monthly-reports',
    'profile',
    'notifications',
  ]),
  employee: new Set<PageId>([
    'dashboard',
    'attendance',
    'attendance-history',
    'leave',
    'claims',
    'profile',
    'notifications',
  ]),
};

export interface ParsedNotificationTarget {
  page: PageId;
  tab?: string;
}

/**
 * Strictly parses an internal notification actionUrl for the signed-in role.
 * Rejects external URLs, protocol-relative URLs, javascript:/data: URIs, and
 * pages the user's role is not permitted to visit.
 */
export function parseNotificationActionUrl(
  rawUrl: string | null | undefined,
  role: UserRole
): ParsedNotificationTarget | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 120) return null;
  if (/[\r\n\t\0\\]/.test(trimmed)) return null;
  if (trimmed.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return null;

  const withoutSlash = trimmed.startsWith('/') ? trimmed.slice(1) : trimmed;
  const [pagePart, queryPart] = withoutSlash.split('?');
  if (!pagePart || !VALID_PAGES.has(pagePart as PageId)) return null;

  const page = pagePart as PageId;
  const allowed = ROLE_ALLOWED_PAGES[role];
  if (!allowed || !allowed.has(page)) return null;

  let tab: string | undefined;
  if (queryPart) {
    const params = new URLSearchParams(queryPart);
    const rawTab = params.get('tab');
    if (rawTab && /^[a-z0-9_-]{1,32}$/i.test(rawTab)) {
      tab = rawTab;
    }
  }

  return tab ? { page, tab } : { page };
}

export function formatRelativeNotificationTime(
  isoString: string | null | undefined,
  nowMs: number = Date.now()
): string {
  if (!isoString) return 'Recently';
  const parsed = Date.parse(isoString);
  if (!Number.isFinite(parsed)) return 'Recently';

  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSec < 60) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay === 1) return 'Yesterday';
  if (diffDay < 7) return `${diffDay}d ago`;

  return new Date(parsed).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}
