import React, { useEffect, useState } from 'react';
import { ChevronRight, LogOut } from 'lucide-react';
import { PageId } from '../../types';
import { useAuth } from '../../context/AuthContext';
import { useAttendance } from '../../context/AttendanceContext';
import { useClaims } from '../../context/ClaimsContext';
import { getAssignedEmployeesForManager } from '../../utils/managerScope';
import { getPendingSundayAttendanceApprovals } from '../../utils/compOffHelpers';
import { BrandLogo } from '../common/BrandLogo';
import { UserAvatar } from '../ui';
import {
  dispatchSaasTab,
  dispatchSettingsTab,
  getActiveSaasTab,
  getActiveSettingsTab,
  getNavigationGroupsForRole,
  isNavItemActive,
  NavBadges,
  NavItemConfig,
  SAAS_TAB_EVENT,
  SETTINGS_TAB_EVENT,
  SettingsTabTarget,
} from '../../config/navigation';
import type { SaasPortalTab } from '../saas/SaasBillingTabs';

interface SidebarProps {
  currentPage: PageId;
  onNavigate: (page: PageId) => void;
}

export function useNavigationBadges(): NavBadges {
  const { user, role } = useAuth();
  const {
    employees,
    pendingRegularizationCount,
    leaveRequests,
    regularizationRequests,
    attendanceHistory,
    compOffCredits,
    attendanceCalendarPolicy,
  } = useAttendance();
  const { claimsEnabled, claims } = useClaims();

  if (role === 'super_admin') return {};

  const pendingLeaveCount = leaveRequests.filter((l) => l.status === 'Pending').length;
  const adminApprovals = pendingRegularizationCount + pendingLeaveCount;

  const employeeMetaById = new Map(
    employees.map((e) => [
      e.employeeId.toLowerCase(),
      { joiningDate: e.joiningDate, relievingDate: e.relievingDate, status: e.status },
    ])
  );
  const assignedEmployeeIds = new Set(
    getAssignedEmployeesForManager(employees, user?.employeeId || '').map((e) => e.employeeId.toLowerCase())
  );
  const managerPendingLeaves = leaveRequests.filter(
    (l) => l.status === 'Pending' && l.employeeId && assignedEmployeeIds.has(l.employeeId.toLowerCase())
  ).length;
  const managerPendingRegs = regularizationRequests.filter(
    (r) => r.status === 'Pending' && r.employeeId && assignedEmployeeIds.has(r.employeeId.toLowerCase())
  ).length;
  const managerPendingSundays =
    role === 'manager'
      ? getPendingSundayAttendanceApprovals({
          attendanceHistory,
          compOffCredits,
          allowedEmployeeIds: assignedEmployeeIds,
          excludeEmployeeId: user?.employeeId,
          weeklyOffDays: attendanceCalendarPolicy?.weeklyOffDays,
          holidays: attendanceCalendarPolicy?.holidays,
          employeeById: employeeMetaById,
        }).length
      : 0;

  const managerClaims = claimsEnabled
    ? claims.filter(
        (c) =>
          c.status === 'Submitted' &&
          c.employeeId &&
          assignedEmployeeIds.has(c.employeeId.toLowerCase())
      ).length
    : 0;
  const adminClaims = claimsEnabled
    ? claims.filter((c) => c.status === 'Manager Approved' || c.status === 'Pending Admin Review').length
    : 0;

  return {
    adminApprovals,
    adminClaims,
    managerApprovals: managerPendingLeaves + managerPendingRegs + managerPendingSundays,
    managerClaims,
  };
}

export function useActiveSubTabs(): {
  activeSaasTab: SaasPortalTab;
  activeSettingsTab: SettingsTabTarget;
} {
  const [activeSaasTab, setActiveSaasTab] = useState<SaasPortalTab>(() => getActiveSaasTab());
  const [activeSettingsTab, setActiveSettingsTab] = useState<SettingsTabTarget>(() => getActiveSettingsTab());

  useEffect(() => {
    const onSaas = (e: Event) => {
      const next = (e as CustomEvent<SaasPortalTab>).detail;
      if (next) setActiveSaasTab(next);
    };
    const onSettings = (e: Event) => {
      const next = (e as CustomEvent<SettingsTabTarget>).detail;
      if (next) setActiveSettingsTab(next);
    };
    window.addEventListener(SAAS_TAB_EVENT, onSaas);
    window.addEventListener(SETTINGS_TAB_EVENT, onSettings);
    return () => {
      window.removeEventListener(SAAS_TAB_EVENT, onSaas);
      window.removeEventListener(SETTINGS_TAB_EVENT, onSettings);
    };
  }, []);

  return { activeSaasTab, activeSettingsTab };
}

export function activateNavItem(item: NavItemConfig, onNavigate: (page: PageId) => void): void {
  if (item.saasTab) {
    dispatchSaasTab(item.saasTab);
  }
  if (item.settingsTab) {
    dispatchSettingsTab(item.settingsTab);
  }
  onNavigate(item.pageId);
}

export const Sidebar: React.FC<SidebarProps> = ({ currentPage, onNavigate }) => {
  const { user, role, companyBranding, logout } = useAuth();
  const { claimsEnabled } = useClaims();
  const badges = useNavigationBadges();
  const { activeSaasTab, activeSettingsTab } = useActiveSubTabs();
  const groups = getNavigationGroupsForRole(role, claimsEnabled);

  return (
    <aside
      aria-label="Primary navigation"
      className="hidden lg:flex flex-col w-64 bg-white border-r border-[#E2E8F0] h-screen sticky top-0 z-30 select-none shrink-0"
    >
      {/* Brand Header */}
      <div className="px-4 py-4 border-b border-[#E2E8F0]">
        <BrandLogo
          logoUrl={role === 'super_admin' ? null : companyBranding?.logoUrl}
          companyName={role === 'super_admin' ? 'AtomSI' : companyBranding?.displayName}
          variant="light"
        />
      </div>

      {/* Grouped Role Navigation */}
      <div className="flex-1 overflow-y-auto px-3 py-4 space-y-5">
        {groups.map((group) => (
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
                    onClick={() => activateNavItem(item, onNavigate)}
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
                    <span className="flex items-center gap-1.5 shrink-0">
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
                      {isActive && <ChevronRight className="w-3.5 h-3.5 text-white/75" />}
                    </span>
                  </button>
                );
              })}
            </nav>
          </div>
        ))}
      </div>

      {/* User Footer */}
      <div className="p-3 border-t border-[#E2E8F0] bg-[#F6F8FB]">
        <div className="flex items-center justify-between gap-2 px-2 py-1.5 rounded-[8px] bg-white border border-[#E2E8F0]">
          <div className="flex items-center gap-2.5 min-w-0">
            <UserAvatar name={user?.name || user?.employeeId} src={user?.avatarUrl} size="sm" />
            <div className="min-w-0">
              <p className="text-xs font-semibold text-[#0F172A] truncate">
                {user?.name || user?.employeeId}
              </p>
              <p className="text-[11px] text-[#5B6B7F] truncate">
                ID: {user?.employeeId}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void logout()}
            aria-label="Sign out"
            title="Sign out"
            className="min-w-[44px] min-h-[44px] -mr-1 inline-flex items-center justify-center rounded-[8px] text-[#475569] hover:bg-[#FEF2F2] hover:text-[#B91C1C] transition-colors shrink-0"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </div>
    </aside>
  );
};
