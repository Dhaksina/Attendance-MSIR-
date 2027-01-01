import React, { useMemo, useState } from 'react';
import {
  Bell,
  CalendarDays,
  Check,
  CheckCheck,
  ChevronRight,
  Clock,
  CreditCard,
  Loader2,
  Receipt,
  ShieldAlert,
} from 'lucide-react';
import type { NotificationCategory, PageId, PersistentNotification } from '../types';
import { useAuth } from '../context/AuthContext';
import { useNotifications } from '../context/NotificationContext';
import { PageHeader, StateBanner, StatusBadge } from '../components/ui';
import {
  dispatchSaasTab,
  dispatchSettingsTab,
  SettingsTabTarget,
} from '../config/navigation';
import type { SaasPortalTab } from '../components/saas/SaasBillingTabs';
import {
  formatRelativeNotificationTime,
  parseNotificationActionUrl,
} from '../utils/notificationNavigation';

interface NotificationsPageProps {
  onNavigate?: (page: PageId) => void;
}

type ReadFilter = 'all' | 'unread' | 'read';
type CategoryFilter = 'all' | NotificationCategory;

const CATEGORY_META: Record<
  NotificationCategory,
  {
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    bg: string;
    fg: string;
    tone: 'info' | 'warning' | 'success' | 'danger' | 'neutral';
  }
> = {
  attendance: {
    label: 'Attendance',
    icon: Clock,
    bg: 'bg-[#EFF6FF]',
    fg: 'text-[#1D4ED8]',
    tone: 'info',
  },
  leave: {
    label: 'Leave',
    icon: CalendarDays,
    bg: 'bg-[#FEF3C7]',
    fg: 'text-[#92400E]',
    tone: 'warning',
  },
  claims: {
    label: 'Claims',
    icon: Receipt,
    bg: 'bg-[#ECFDF5]',
    fg: 'text-[#047857]',
    tone: 'success',
  },
  billing: {
    label: 'Billing',
    icon: CreditCard,
    bg: 'bg-[#FEF2F2]',
    fg: 'text-[#B91C1C]',
    tone: 'danger',
  },
  system: {
    label: 'System',
    icon: ShieldAlert,
    bg: 'bg-[#F1F5F9]',
    fg: 'text-[#0F2D52]',
    tone: 'neutral',
  },
};

export const NotificationsPage: React.FC<NotificationsPageProps> = ({ onNavigate }) => {
  const { role } = useAuth();
  const {
    notifications,
    unreadCount,
    isUnreadCountExact,
    isLoading,
    error,
    hasMore,
    isLoadingMore,
    isMarkingAll,
    markAsRead,
    markAllAsRead,
    loadMore,
    retry,
  } = useNotifications();

  const [readFilter, setReadFilter] = useState<ReadFilter>('all');
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('all');
  const [actionError, setActionError] = useState<string | null>(null);

  const filteredNotifications = useMemo(() => {
    return notifications.filter((item) => {
      if (readFilter === 'unread' && item.read) return false;
      if (readFilter === 'read' && !item.read) return false;
      if (categoryFilter !== 'all' && item.category !== categoryFilter) return false;
      return true;
    });
  }, [notifications, readFilter, categoryFilter]);

  const handleOpenNotification = (notif: PersistentNotification) => {
    setActionError(null);
    if (!notif.read) {
      void markAsRead(notif.id).catch((err: any) => {
        console.warn('Notification markAsRead failed:', err?.code || 'unknown');
        setActionError('Unable to mark notification as read. Please try again.');
      });
    }
    if (!onNavigate) return;
    const target = parseNotificationActionUrl(notif.actionUrl, role);
    if (!target) return;
    if (target.page === 'super-admin-dashboard' && target.tab) {
      dispatchSaasTab(target.tab as SaasPortalTab);
    } else if (target.page === 'settings' && target.tab) {
      dispatchSettingsTab(target.tab as SettingsTabTarget);
    }
    onNavigate(target.page);
  };

  const unreadLabel =
    !isUnreadCountExact && unreadCount >= 50 ? `${unreadCount}+` : String(unreadCount);

  return (
    <div className="space-y-6 pb-8">
      <PageHeader
        title="Notifications"
        subtitle={
          role === 'super_admin'
            ? 'Platform-level registrations, billing verifications, and operational alerts.'
            : 'Persistent updates for approvals, attendance, claims, billing, and workspace activity.'
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {unreadCount > 0 ? (
              <StatusBadge tone="danger" label={`${unreadLabel} unread`} />
            ) : (
              <StatusBadge tone="neutral" label="All caught up" />
            )}
            <button
              type="button"
              disabled={unreadCount === 0 || isMarkingAll}
              onClick={() => void markAllAsRead()}
              className="min-h-[40px] px-3.5 py-2 rounded-[8px] text-xs font-semibold text-[#0F2D52] bg-white hover:bg-[#F1F5F9] border border-[#CBD5E1] disabled:opacity-50 disabled:cursor-not-allowed transition-colors inline-flex items-center gap-2 whitespace-nowrap"
            >
              {isMarkingAll ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <CheckCheck className="w-4 h-4 text-[#1D4ED8]" />
              )}
              <span>{isMarkingAll ? 'Marking Read…' : 'Mark All as Read'}</span>
            </button>
          </div>
        }
      />

      {error && (
        <StateBanner
          variant="error"
          message={error}
          onRetry={retry}
          retryLabel="Retry"
        />
      )}

      {actionError && (
        <StateBanner
          variant="error"
          message={actionError}
        />
      )}

      {/* Filter Bar */}
      <div className="bg-white rounded-[12px] border border-[#E2E8F0] p-3 sm:p-4 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by read status">
          {(
            [
              { id: 'all', label: 'All' },
              { id: 'unread', label: 'Unread' },
              { id: 'read', label: 'Read' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setReadFilter(tab.id)}
              className={`min-h-[36px] px-3 py-1.5 rounded-[8px] text-xs font-semibold transition-colors whitespace-nowrap ${
                readFilter === tab.id
                  ? 'bg-[#0F2D52] text-white'
                  : 'bg-[#F8FAFC] text-[#475569] border border-[#E2E8F0] hover:bg-[#F1F5F9]'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by category">
          {(
            [
              { id: 'all', label: 'All Categories' },
              { id: 'attendance', label: 'Attendance' },
              { id: 'leave', label: 'Leave' },
              { id: 'claims', label: 'Claims' },
              { id: 'billing', label: 'Billing' },
              { id: 'system', label: 'System' },
            ] as const
          ).map((cat) => (
            <button
              key={cat.id}
              type="button"
              onClick={() => setCategoryFilter(cat.id)}
              className={`min-h-[36px] px-3 py-1.5 rounded-[8px] text-xs font-medium transition-colors whitespace-nowrap ${
                categoryFilter === cat.id
                  ? 'bg-[#EFF6FF] text-[#1D4ED8] border border-[#BFDBFE] font-semibold'
                  : 'bg-white text-[#475569] border border-[#E2E8F0] hover:bg-[#F8FAFC]'
              }`}
            >
              {cat.label}
            </button>
          ))}
        </div>
      </div>

      {/* Notifications List */}
      <div className="bg-white rounded-[12px] border border-[#E2E8F0] overflow-hidden">
        {isLoading && notifications.length === 0 ? (
          <div className="p-12 text-center text-sm text-[#5B6B7F] flex flex-col items-center gap-2">
            <Loader2 className="w-6 h-6 animate-spin text-[#0F2D52]" />
            <span>Loading notifications…</span>
          </div>
        ) : filteredNotifications.length === 0 ? (
          <div className="p-12 text-center">
            <div className="w-12 h-12 rounded-full bg-[#F1F5F9] flex items-center justify-center mx-auto mb-3">
              <Bell className="w-5 h-5 text-[#64748B]" />
            </div>
            <h3 className="text-sm font-semibold text-[#0F172A]">No notifications found</h3>
            <p className="text-xs text-[#5B6B7F] mt-1">
              {readFilter !== 'all' || categoryFilter !== 'all'
                ? 'Try clearing your active filters to see older or read notifications.'
                : 'You are all caught up with your updates.'}
            </p>
          </div>
        ) : (
          <div className="divide-y divide-[#E2E8F0]">
            {filteredNotifications.map((notif) => {
              const meta = CATEGORY_META[notif.category] || CATEGORY_META.system;
              const Icon = meta.icon;
              const hasTarget = Boolean(parseNotificationActionUrl(notif.actionUrl, role) && onNavigate);

              return (
                <div
                  key={notif.id}
                  data-testid={`notifications-page-item-${notif.id}`}
                  className={`p-4 sm:p-5 flex flex-col sm:flex-row sm:items-start justify-between gap-3 transition-colors ${
                    notif.read ? 'bg-white hover:bg-[#F8FAFC]' : 'bg-[#F4F8FD] hover:bg-[#EAF2FB]'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => handleOpenNotification(notif)}
                    className="flex items-start gap-3.5 text-left min-w-0 flex-1"
                  >
                    <div
                      className={`w-10 h-10 rounded-[10px] flex items-center justify-center shrink-0 mt-0.5 ${meta.bg} ${meta.fg}`}
                    >
                      <Icon className="w-5 h-5" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`text-sm leading-snug ${
                            notif.read ? 'font-medium text-[#334155]' : 'font-semibold text-[#0F172A]'
                          }`}
                        >
                          {notif.title}
                        </span>
                        {!notif.read && (
                          <span className="w-2 h-2 rounded-full bg-[#2563EB] shrink-0" aria-label="Unread" />
                        )}
                        <StatusBadge tone={meta.tone} label={meta.label} />
                        {notif.priority === 'important' && (
                          <StatusBadge tone="warning" label="Important" />
                        )}
                      </div>
                      <p className="text-xs sm:text-[13px] text-[#475569] mt-1 leading-relaxed break-words">
                        {notif.message}
                      </p>
                      <div className="flex items-center gap-2 mt-2 text-[11px] text-[#64748B]">
                        <span>{formatRelativeNotificationTime(notif.createdAt)}</span>
                        {notif.read && notif.readAt && (
                          <>
                            <span aria-hidden="true">•</span>
                            <span>Read</span>
                          </>
                        )}
                      </div>
                    </div>
                  </button>

                  <div className="flex items-center gap-2 self-end sm:self-center shrink-0">
                    {!notif.read && (
                      <button
                        type="button"
                        onClick={() => void markAsRead(notif.id)}
                        className="min-h-[36px] px-3 py-1.5 rounded-[8px] text-xs font-semibold text-[#1D4ED8] bg-white hover:bg-[#EFF6FF] border border-[#BFDBFE] inline-flex items-center gap-1 whitespace-nowrap"
                      >
                        <Check className="w-3.5 h-3.5" />
                        <span>Mark read</span>
                      </button>
                    )}
                    {hasTarget && (
                      <button
                        type="button"
                        onClick={() => handleOpenNotification(notif)}
                        className="min-h-[36px] px-3 py-1.5 rounded-[8px] text-xs font-semibold text-[#0F2D52] bg-white hover:bg-[#F1F5F9] border border-[#CBD5E1] inline-flex items-center gap-1 whitespace-nowrap"
                      >
                        <span>Open</span>
                        <ChevronRight className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {hasMore && (
          <div className="px-4 py-3 border-t border-[#E2E8F0] bg-[#F8FAFC] text-center">
            <button
              type="button"
              disabled={isLoadingMore}
              onClick={() => void loadMore()}
              className="min-h-[40px] px-4 py-2 rounded-[8px] text-xs font-semibold text-[#0F2D52] bg-white hover:bg-[#F1F5F9] border border-[#CBD5E1] disabled:opacity-50 inline-flex items-center gap-2"
            >
              {isLoadingMore && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>{isLoadingMore ? 'Loading Older Notifications…' : 'Load Older Notifications'}</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
