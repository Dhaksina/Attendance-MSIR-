import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Bell,
  CalendarDays,
  CheckCheck,
  Clock,
  CreditCard,
  Receipt,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react';
import type { NotificationCategory, PageId, PersistentNotification } from '../../types';
import { useAuth } from '../../context/AuthContext';
import { useNotifications } from '../../context/NotificationContext';
import {
  dispatchSaasTab,
  dispatchSettingsTab,
  SettingsTabTarget,
} from '../../config/navigation';
import type { SaasPortalTab } from '../saas/SaasBillingTabs';
import {
  formatRelativeNotificationTime,
  parseNotificationActionUrl,
} from '../../utils/notificationNavigation';

interface NotificationBellProps {
  onNavigate: (page: PageId) => void;
}

const POPOVER_LIMIT = 8;

const CATEGORY_META: Record<
  NotificationCategory,
  { label: string; icon: React.ComponentType<{ className?: string }>; bg: string; fg: string }
> = {
  attendance: { label: 'Attendance', icon: Clock, bg: 'bg-[#EFF6FF]', fg: 'text-[#1D4ED8]' },
  leave: { label: 'Leave', icon: CalendarDays, bg: 'bg-[#FEF3C7]', fg: 'text-[#92400E]' },
  claims: { label: 'Claims', icon: Receipt, bg: 'bg-[#ECFDF5]', fg: 'text-[#047857]' },
  billing: { label: 'Billing', icon: CreditCard, bg: 'bg-[#FEF2F2]', fg: 'text-[#B91C1C]' },
  system: { label: 'System', icon: ShieldAlert, bg: 'bg-[#F1F5F9]', fg: 'text-[#0F2D52]' },
};

export const NotificationBell: React.FC<NotificationBellProps> = ({ onNavigate }) => {
  const { role } = useAuth();
  const {
    notifications,
    unreadCount,
    isUnreadCountExact,
    isLoading,
    error,
    isMarkingAll,
    markAsRead,
    markAllAsRead,
    retry,
  } = useNotifications();

  const [isOpen, setIsOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsOpen(false);
    };
    const onClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('mousedown', onClick);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mousedown', onClick);
    };
  }, [isOpen]);

  const handleSelectNotification = (notif: PersistentNotification) => {
    if (!notif.read) {
      void markAsRead(notif.id).catch((err: any) => {
        console.warn('Notification markAsRead failed:', err?.code || 'unknown');
      });
    }
    const target = parseNotificationActionUrl(notif.actionUrl, role);
    setIsOpen(false);
    if (!target) return;
    if (target.page === 'super-admin-dashboard' && target.tab) {
      dispatchSaasTab(target.tab as SaasPortalTab);
    } else if (target.page === 'settings' && target.tab) {
      dispatchSettingsTab(target.tab as SettingsTabTarget);
    }
    onNavigate(target.page);
  };

  const recentSlice = notifications.slice(0, POPOVER_LIMIT);
  const badgeLabel =
    unreadCount > 99 ? '99+' : !isUnreadCountExact && unreadCount >= 50 ? '50+' : String(unreadCount);

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        aria-label={unreadCount > 0 ? `Open notifications (${badgeLabel} unread)` : 'Open notifications'}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        data-testid="notification-bell-button"
        onClick={() => setIsOpen((prev) => !prev)}
        className="relative min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-[8px] text-[#475569] hover:text-[#0F2D52] hover:bg-[#F1F5F9] border border-transparent hover:border-[#E2E8F0] transition-colors"
      >
        <Bell className="w-5 h-5" />
        {unreadCount > 0 && (
          <span
            data-testid="notification-unread-badge"
            className="absolute top-1.5 right-1 min-w-[18px] h-[18px] px-1 rounded-full bg-[#B91C1C] text-white text-[10px] font-bold leading-none inline-flex items-center justify-center tabular-nums ring-2 ring-white"
          >
            {badgeLabel}
          </span>
        )}
      </button>

      {isOpen && (
        <div
          role="dialog"
          aria-label="Recent notifications"
          data-testid="notification-popover"
          className="fixed left-3 right-3 top-[60px] sm:absolute sm:left-auto sm:right-0 sm:top-full sm:mt-2 sm:w-96 max-w-[calc(100vw-24px)] bg-white rounded-[12px] border border-[#E2E8F0] shadow-lg overflow-hidden z-40"
        >
          {/* Header */}
          <div className="px-4 py-3 border-b border-[#E2E8F0] bg-[#F8FAFC] flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <h2 className="text-sm font-semibold text-[#0F172A] truncate">Notifications</h2>
              {unreadCount > 0 && (
                <span className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-[#FEF2F2] text-[#B91C1C] border border-[#FECACA] tabular-nums">
                  {badgeLabel} unread
                </span>
              )}
            </div>
            {unreadCount > 0 && (
              <button
                type="button"
                disabled={isMarkingAll}
                onClick={() => void markAllAsRead()}
                className="inline-flex items-center gap-1 text-xs font-semibold text-[#1D4ED8] hover:text-[#0F2D52] disabled:opacity-50 whitespace-nowrap"
              >
                <CheckCheck className="w-3.5 h-3.5" />
                <span>{isMarkingAll ? 'Marking…' : 'Mark all read'}</span>
              </button>
            )}
          </div>

          {/* Body */}
          <div className="max-h-[360px] overflow-y-auto divide-y divide-[#F1F5F9]">
            {isLoading && notifications.length === 0 ? (
              <div className="p-6 text-center text-xs text-[#5B6B7F]">
                Loading notifications…
              </div>
            ) : error && notifications.length === 0 ? (
              <div className="p-6 text-center space-y-2">
                <AlertCircle className="w-6 h-6 text-[#B91C1C] mx-auto" />
                <p className="text-xs font-medium text-[#0F172A]">Unable to load notifications</p>
                <p className="text-[11px] text-[#5B6B7F]">{error}</p>
                <button
                  type="button"
                  onClick={retry}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[8px] text-xs font-semibold bg-[#F1F5F9] text-[#0F2D52] hover:bg-[#E2E8F0]"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Retry</span>
                </button>
              </div>
            ) : recentSlice.length === 0 ? (
              <div className="p-8 text-center">
                <Bell className="w-7 h-7 text-[#CBD5E1] mx-auto mb-2" />
                <p className="text-xs font-semibold text-[#0F172A]">You&apos;re all caught up</p>
                <p className="text-[11px] text-[#5B6B7F] mt-0.5">No recent notifications yet.</p>
              </div>
            ) : (
              recentSlice.map((notif) => {
                const meta = CATEGORY_META[notif.category] || CATEGORY_META.system;
                const Icon = meta.icon;
                return (
                  <button
                    key={notif.id}
                    type="button"
                    data-testid={`notification-item-${notif.id}`}
                    onClick={() => handleSelectNotification(notif)}
                    className={`w-full text-left px-4 py-3 flex items-start gap-3 transition-colors ${
                      notif.read
                        ? 'bg-white hover:bg-[#F8FAFC]'
                        : 'bg-[#F4F8FD] hover:bg-[#EAF2FB]'
                    }`}
                  >
                    <div
                      className={`w-8 h-8 rounded-[8px] flex items-center justify-center shrink-0 mt-0.5 ${meta.bg} ${meta.fg}`}
                    >
                      <Icon className="w-4 h-4" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-start justify-between gap-2">
                        <p
                          className={`text-xs leading-snug line-clamp-1 ${
                            notif.read ? 'font-medium text-[#334155]' : 'font-semibold text-[#0F172A]'
                          }`}
                        >
                          {notif.title}
                        </p>
                        {!notif.read && (
                          <span
                            className="w-2 h-2 rounded-full bg-[#2563EB] shrink-0 mt-1"
                            aria-label="Unread"
                          />
                        )}
                      </div>
                      <p className="text-[11px] text-[#475569] mt-0.5 line-clamp-2 leading-relaxed">
                        {notif.message}
                      </p>
                      <div className="flex items-center gap-2 mt-1.5 text-[10px] text-[#64748B]">
                        <span className="font-semibold uppercase tracking-[0.04em]">{meta.label}</span>
                        <span aria-hidden="true">•</span>
                        <span>{formatRelativeNotificationTime(notif.createdAt)}</span>
                      </div>
                    </div>
                  </button>
                );
              })
            )}
          </div>

          {/* Footer */}
          <div className="px-4 py-2.5 border-t border-[#E2E8F0] bg-[#F8FAFC]">
            <button
              type="button"
              data-testid="view-all-notifications-button"
              onClick={() => {
                setIsOpen(false);
                onNavigate('notifications');
              }}
              className="w-full py-1.5 text-center text-xs font-semibold text-[#0F2D52] hover:text-[#1D4ED8] transition-colors"
            >
              View All Notifications
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
