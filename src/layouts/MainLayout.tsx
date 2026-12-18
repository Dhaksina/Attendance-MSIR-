import React, { useState } from 'react';
import { LogOut } from 'lucide-react';
import {
  activateNavItem,
  Sidebar,
  useActiveSubTabs,
  useNavigationBadges,
} from '../components/navigation/Sidebar';
import { TopHeader } from '../components/navigation/TopHeader';
import { MobileNav } from '../components/navigation/MobileNav';
import { PageId } from '../types';
import { useAuth } from '../context/AuthContext';
import { useAttendance } from '../context/AttendanceContext';
import { useClaims } from '../context/ClaimsContext';
import { BrandLogo } from '../components/common/BrandLogo';
import { SlideOverDrawer, StateBanner, UserAvatar } from '../components/ui';
import { getNavigationGroupsForRole, isNavItemActive } from '../config/navigation';

interface MainLayoutProps {
  currentPage: PageId;
  onNavigate: (page: PageId) => void;
  children: React.ReactNode;
}

export const MainLayout: React.FC<MainLayoutProps> = ({
  currentPage,
  onNavigate,
  children,
}) => {
  const { role, logout, user, companyBranding } = useAuth();
  const { claimsEnabled } = useClaims();
  const { policyLoadError, retryAttendancePolicyLoad } = useAttendance();
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);

  const navGroups = getNavigationGroupsForRole(role, claimsEnabled);
  const badges = useNavigationBadges();
  const { activeSaasTab, activeSettingsTab } = useActiveSubTabs();

  return (
    <div className="min-h-screen bg-[#F6F8FB] flex">
      {/* Desktop Sidebar (lg+) */}
      <Sidebar currentPage={currentPage} onNavigate={onNavigate} />

      {/* Mobile & Tablet Slide-Over Navigation Drawer (<1024px) */}
      <SlideOverDrawer
        open={mobileDrawerOpen}
        onClose={() => setMobileDrawerOpen(false)}
        title="Navigation"
        header={
          <BrandLogo
            logoUrl={role === 'super_admin' ? null : companyBranding?.logoUrl}
            companyName={role === 'super_admin' ? 'AtomSI' : companyBranding?.displayName}
            variant="light"
          />
        }
        footer={
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <UserAvatar name={user?.name || user?.employeeId} src={user?.avatarUrl} size="sm" />
              <div className="min-w-0">
                <p className="text-xs font-semibold text-[#0F172A] truncate">
                  {user?.name || user?.employeeId}
                </p>
                <p className="text-[11px] text-[#5B6B7F] truncate">{user?.employeeId}</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                setMobileDrawerOpen(false);
                void logout();
              }}
              className="min-h-[44px] px-3 rounded-[8px] text-xs font-semibold text-[#B91C1C] hover:bg-[#FEF2F2] inline-flex items-center gap-1.5 shrink-0"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>Sign Out</span>
            </button>
          </div>
        }
      >
        <div className="space-y-5">
          {navGroups.map((group) => (
            <div key={group.id}>
              <div className="px-2.5 mb-1.5 flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-[0.05em] text-[#5B6B7F]">
                  {group.label}
                </span>
                {group.roleTag && (
                  <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-[#EFF6FF] text-[#1D4ED8] border border-[#BFDBFE]">
                    {group.roleTag}
                  </span>
                )}
              </div>
              <nav className="space-y-1">
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const isActive = isNavItemActive(item, currentPage, activeSaasTab, activeSettingsTab);
                  const badgeCount = item.badgeKey ? Number(badges[item.badgeKey] || 0) : 0;

                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-current={isActive ? 'page' : undefined}
                      onClick={() => {
                        activateNavItem(item, onNavigate);
                        setMobileDrawerOpen(false);
                      }}
                      className={`w-full min-h-[44px] flex items-center justify-between px-3 py-2 rounded-[8px] text-[13px] font-medium transition-colors ${
                        isActive
                          ? 'bg-[#0F2D52] text-white font-semibold'
                          : 'text-[#475569] hover:bg-[#F1F5F9] hover:text-[#0F172A]'
                      }`}
                    >
                      <span className="flex items-center gap-2.5 min-w-0">
                        <Icon
                          className={`w-4 h-4 shrink-0 ${
                            isActive ? 'text-[#F5C542]' : 'text-[#5B6B7F]'
                          }`}
                        />
                        <span className="truncate">{item.label}</span>
                      </span>
                      {badgeCount > 0 && (
                        <span
                          className={`px-1.5 py-0.5 rounded-full text-[10px] font-semibold tabular-nums ${
                            isActive
                              ? 'bg-white/20 text-white'
                              : 'bg-[#FEF2F2] text-[#B91C1C] border border-[#FECACA]'
                          }`}
                        >
                          {badgeCount}
                        </span>
                      )}
                    </button>
                  );
                })}
              </nav>
            </div>
          ))}
        </div>
      </SlideOverDrawer>

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0 pb-20 md:pb-0">
        <TopHeader
          currentPage={currentPage}
          onNavigate={onNavigate}
          onOpenMobileMenu={() => setMobileDrawerOpen(true)}
        />

        <main className="flex-1 px-4 sm:px-6 lg:px-8 py-6 max-w-7xl w-full mx-auto">
          {policyLoadError && (
            <StateBanner
              variant="error"
              message={policyLoadError}
              onRetry={() => void retryAttendancePolicyLoad()}
              retryLabel="Retry Policy Load"
              className="mb-4"
            />
          )}
          {children}
        </main>
      </div>

      {/* Role-Specific Mobile Bottom Navigation (<768px) */}
      <MobileNav
        currentPage={currentPage}
        onNavigate={onNavigate}
        onOpenMoreMenu={() => setMobileDrawerOpen(true)}
      />
    </div>
  );
};
