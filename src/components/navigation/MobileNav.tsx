import React, { useState } from 'react';
import { AlertCircle, MoreHorizontal, Power, X } from 'lucide-react';
import { PageId } from '../../types';
import { useAttendance } from '../../context/AttendanceContext';
import { useAuth } from '../../context/AuthContext';
import {
  getRoleMobileBarItems,
  isNavItemActive,
  NavItemConfig,
} from '../../config/navigation';
import { activateNavItem, useActiveSubTabs, useNavigationBadges } from './Sidebar';

interface MobileNavProps {
  currentPage: PageId;
  onNavigate: (page: PageId) => void;
  onOpenMoreMenu?: () => void;
}

export const MobileNav: React.FC<MobileNavProps> = ({
  currentPage,
  onNavigate,
  onOpenMoreMenu,
}) => {
  const { isCheckedIn, isCheckedOut, isTrackingLocation, checkIn, checkOut } = useAttendance();
  const { role } = useAuth();
  const badges = useNavigationBadges();
  const { activeSaasTab, activeSettingsTab } = useActiveSubTabs();
  const [actionError, setActionError] = useState<string | null>(null);

  const mobileBar = getRoleMobileBarItems(role);

  const handleCenterAction = async () => {
    if (isTrackingLocation) return;
    setActionError(null);
    try {
      if (!isCheckedIn) {
        await checkIn();
      } else if (!isCheckedOut) {
        await checkOut();
      } else {
        onNavigate('attendance');
      }
    } catch (err: any) {
      setActionError(err?.message || 'Unable to record attendance.');
    }
  };

  const renderTabButton = (item: NavItemConfig) => {
    const Icon = item.icon;
    const isActive = isNavItemActive(item, currentPage, activeSaasTab, activeSettingsTab);
    const badgeCount = item.badgeKey ? Number(badges[item.badgeKey] || 0) : 0;

    return (
      <button
        key={item.id}
        type="button"
        aria-current={isActive ? 'page' : undefined}
        onClick={() => activateNavItem(item, onNavigate)}
        className={`relative min-w-[48px] min-h-[44px] flex flex-col items-center justify-center px-1.5 py-1 rounded-[8px] transition-colors ${
          isActive ? 'text-[#0F2D52] font-semibold' : 'text-[#5B6B7F] hover:text-[#0F172A]'
        }`}
      >
        <span className="relative">
          <Icon className="w-5 h-5" />
          {badgeCount > 0 && (
            <span className="absolute -top-1 -right-2 min-w-[16px] h-4 px-1 rounded-full bg-[#B91C1C] text-white text-[9px] font-bold flex items-center justify-center tabular-nums">
              {badgeCount > 99 ? '99+' : badgeCount}
            </span>
          )}
        </span>
        <span className="text-[10px] leading-tight mt-0.5 truncate max-w-[64px]">{item.label}</span>
      </button>
    );
  };

  return (
    <>
      {actionError && (
        <div
          role="alert"
          className="md:hidden fixed bottom-20 left-3 right-3 z-50 bg-[#FEF2F2] border border-[#FECACA] text-[#B91C1C] px-3.5 py-2.5 rounded-[12px] shadow-soft-lg flex items-center justify-between gap-2 text-xs"
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span className="font-semibold truncate">{actionError}</span>
          </div>
          <button
            type="button"
            aria-label="Dismiss error"
            onClick={() => setActionError(null)}
            className="min-w-[44px] min-h-[44px] -mr-2 inline-flex items-center justify-center rounded-[8px] hover:bg-red-100 shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Mobile-only bottom bar (<768px); Tablet (768px-1023px) uses SlideOverDrawer */}
      <nav
        aria-label="Mobile navigation"
        className="md:hidden fixed bottom-0 left-0 right-0 z-40 bg-white/95 backdrop-blur-md border-t border-[#E2E8F0] px-2 pt-1.5 pb-safe shadow-[0_-2px_12px_rgba(15,23,42,0.06)]"
      >
        {mobileBar.mode === 'five-tab' ? (
          <div className="grid grid-cols-5 items-center gap-0.5 pb-1">
            {mobileBar.items.map(renderTabButton)}
          </div>
        ) : (
          <div className="grid grid-cols-5 items-center pb-1">
            {renderTabButton(mobileBar.items[0])}
            {renderTabButton(mobileBar.items[1])}

            {/* Center Check In / Check Out Action — STRICTLY Employee & Manager ONLY.
                Context-aware: flat secondary button when Dashboard hero/punch bar is already visible,
                elevated primary FAB on all other pages so there is never a duplicate primary CTA. */}
            {(() => {
              const isDashboardHeroVisible =
                currentPage === 'dashboard' || currentPage === 'manager-dashboard';
              return (
                <div
                  className={
                    isDashboardHeroVisible
                      ? 'flex flex-col items-center justify-center'
                      : '-mt-5 flex flex-col items-center justify-center'
                  }
                >
                  <button
                    type="button"
                    onClick={() => void handleCenterAction()}
                    disabled={isTrackingLocation}
                    aria-label={
                      !isCheckedIn ? 'Quick Check In' : !isCheckedOut ? 'Quick Check Out' : 'Attendance completed'
                    }
                    className={
                      isDashboardHeroVisible
                        ? `min-w-[44px] min-h-[44px] px-2 py-1 rounded-[8px] flex flex-col items-center justify-center transition-colors disabled:opacity-60 ${
                            !isCheckedIn
                              ? 'text-[#0F2D52] bg-[#F1F5F9] border border-[#CBD5E1]'
                              : !isCheckedOut
                              ? 'text-[#92400E] bg-[#FFFBEB] border border-[#FDE68A]'
                              : 'text-[#047857] bg-[#ECFDF5] border border-[#A7F3D0]'
                          }`
                        : `w-12 h-12 rounded-full flex items-center justify-center text-white shadow-soft-md active:scale-95 transition-transform border-2 border-white disabled:opacity-60 ${
                            !isCheckedIn
                              ? 'bg-[#0F2D52]'
                              : !isCheckedOut
                              ? 'bg-[#92400E]'
                              : 'bg-[#047857]'
                          }`
                    }
                  >
                    <Power className={isDashboardHeroVisible ? 'w-4 h-4' : 'w-5 h-5 stroke-[2.25]'} />
                    {isDashboardHeroVisible && (
                      <span className="text-[9px] font-semibold leading-tight mt-0.5">
                        {!isCheckedIn ? 'Punch' : !isCheckedOut ? 'Out' : 'Done'}
                      </span>
                    )}
                  </button>
                  {!isDashboardHeroVisible && (
                    <span className="text-[10px] font-semibold text-[#0F2D52] mt-0.5 leading-tight">
                      {!isCheckedIn ? 'Check In' : !isCheckedOut ? 'Check Out' : 'Done'}
                    </span>
                  )}
                </div>
              );
            })()}

            {renderTabButton(mobileBar.items[2])}

            <button
              type="button"
              onClick={() => onOpenMoreMenu?.()}
              aria-label="Open more navigation options"
              className="min-w-[48px] min-h-[44px] flex flex-col items-center justify-center px-1.5 py-1 rounded-[8px] text-[#5B6B7F] hover:text-[#0F172A] transition-colors"
            >
              <MoreHorizontal className="w-5 h-5" />
              <span className="text-[10px] leading-tight mt-0.5">More</span>
            </button>
          </div>
        )}
      </nav>
    </>
  );
};
