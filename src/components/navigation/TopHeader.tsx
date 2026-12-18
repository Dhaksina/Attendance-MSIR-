import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  LogOut,
  MapPin,
  Menu,
  Settings,
  User,
} from 'lucide-react';
import { PageId } from '../../types';
import { useAuth } from '../../context/AuthContext';
import { useAttendance } from '../../context/AttendanceContext';
import { BrandLogo } from '../common/BrandLogo';
import { UserAvatar } from '../ui';
import { getPageMeta } from '../../config/navigation';
import { useActiveSubTabs } from './Sidebar';
import { NotificationBell } from './NotificationBell';

interface TopHeaderProps {
  currentPage: PageId;
  onNavigate: (page: PageId) => void;
  onOpenMobileMenu: () => void;
}

export const TopHeader: React.FC<TopHeaderProps> = ({
  currentPage,
  onNavigate,
  onOpenMobileMenu,
}) => {
  const { user, role, companyBranding, logout } = useAuth();
  const {
    isCheckedIn,
    isCheckedOut,
    checkInTime,
    checkInLocation,
    checkOutLocation,
  } = useAttendance();
  const { activeSaasTab, activeSettingsTab } = useActiveSubTabs();

  const [currentTime, setCurrentTime] = useState<string>('');
  const [currentDateFormatted, setCurrentDateFormatted] = useState<string>('');
  const [isProfileOpen, setIsProfileOpen] = useState<boolean>(false);
  const profileRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const updateTime = () => {
      const now = new Date();
      setCurrentTime(
        now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true })
      );
      setCurrentDateFormatted(
        now.toLocaleDateString('en-US', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
      );
    };
    updateTime();
    const interval = setInterval(updateTime, 15000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    if (!isProfileOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsProfileOpen(false);
    };
    const onClick = (e: MouseEvent) => {
      if (profileRef.current && !profileRef.current.contains(e.target as Node)) {
        setIsProfileOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('mousedown', onClick);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mousedown', onClick);
    };
  }, [isProfileOpen]);

  const pageMeta = getPageMeta(currentPage, role, activeSaasTab, activeSettingsTab);
  const showAttendancePill = role === 'employee' || role === 'manager';

  return (
    <header className="sticky top-0 z-20 h-14 lg:h-16 bg-white/95 backdrop-blur-md border-b border-[#E2E8F0] px-3 sm:px-4 lg:px-8 flex items-center justify-between gap-3">
      {/* Left: Mobile Hamburger + Compact Brand + Page Title / Breadcrumb */}
      <div className="flex items-center gap-2 sm:gap-3 min-w-0 flex-1">
        <button
          type="button"
          onClick={onOpenMobileMenu}
          className="lg:hidden min-w-[44px] min-h-[44px] -ml-1 inline-flex items-center justify-center rounded-[8px] text-[#0F2D52] hover:bg-[#F1F5F9] transition-colors shrink-0"
          aria-label="Open navigation menu"
        >
          <Menu className="w-5 h-5" />
        </button>

        {/* Mobile/Tablet compact logo icon */}
        <div className="lg:hidden shrink-0 flex items-center">
          {role !== 'super_admin' && companyBranding?.logoUrl ? (
            <img
              src={companyBranding.logoUrl}
              alt={companyBranding.displayName || 'Company logo'}
              className="h-7 w-7 rounded-[6px] object-contain border border-[#E2E8F0] bg-white p-0.5"
            />
          ) : (
            <img src="/atomsi-icon.svg" alt="AtomSI" className="h-7 w-7 rounded-[6px]" />
          )}
        </div>

        <div className="min-w-0 flex-1">
          <div className="hidden lg:flex items-center gap-1.5 text-[11px] font-medium text-[#5B6B7F] leading-none mb-1">
            <span>{pageMeta.group}</span>
            <span aria-hidden="true">/</span>
            <span className="text-[#0F172A] font-semibold">{pageMeta.title}</span>
          </div>
          <div className="flex items-center gap-2 min-w-0">
            <h1 className="text-[15px] lg:text-[17px] font-bold text-[#0F172A] tracking-[-0.01em] truncate leading-tight">
              {pageMeta.title}
            </h1>
            <span className="hidden xl:inline-flex items-center gap-1.5 text-[11px] font-medium text-[#5B6B7F] shrink-0">
              <span>•</span>
              <span>{currentDateFormatted}</span>
              <span className="tabular-nums font-semibold text-[#1D4ED8] bg-[#EFF6FF] border border-[#BFDBFE] px-1.5 py-0.5 rounded-[6px]">
                {currentTime}
              </span>
            </span>
          </div>
        </div>
      </div>

      {/* Right: Attendance Pill (Employee & Manager ONLY) + Profile Dropdown */}
      <div className="flex items-center gap-2 sm:gap-3 shrink-0">
        {showAttendancePill && (
          <div className="hidden xl:flex items-center gap-2 px-3 py-1.5 rounded-full bg-[#F6F8FB] border border-[#E2E8F0]">
            {isCheckedIn && !isCheckedOut ? (
              <>
                <span className="w-2 h-2 rounded-full bg-[#047857]" aria-hidden="true" />
                <span className="text-xs font-semibold text-[#0F172A] flex items-center gap-1.5">
                  <span>Checked In:</span>
                  <span className="text-[#1D4ED8] tabular-nums">{checkInTime}</span>
                  {checkInLocation?.city && (
                    <span className="text-[11px] text-[#5B6B7F] flex items-center gap-0.5 border-l border-[#E2E8F0] pl-2 font-normal">
                      <MapPin className="w-3 h-3 text-[#2563EB]" />
                      <span>{checkInLocation.city}</span>
                    </span>
                  )}
                </span>
              </>
            ) : isCheckedOut ? (
              <>
                <CheckCircle2 className="w-3.5 h-3.5 text-[#047857]" />
                <span className="text-xs font-semibold text-[#0F172A] flex items-center gap-1.5">
                  <span>Shift Completed</span>
                  {checkOutLocation?.city && (
                    <span className="text-[11px] text-[#5B6B7F] flex items-center gap-0.5 border-l border-[#E2E8F0] pl-2 font-normal">
                      <MapPin className="w-3 h-3 text-[#92400E]" />
                      <span>{checkOutLocation.city}</span>
                    </span>
                  )}
                </span>
              </>
            ) : (
              <>
                <AlertCircle className="w-3.5 h-3.5 text-[#92400E]" />
                <span className="text-xs font-medium text-[#475569]">Not Checked In</span>
              </>
            )}
          </div>
        )}

        {/* Notification Bell & Popover (All 4 Roles) */}
        <NotificationBell onNavigate={onNavigate} />

        {/* User Profile Dropdown */}
        <div ref={profileRef} className="relative">
          <button
            type="button"
            aria-label="Open user menu"
            aria-haspopup="menu"
            aria-expanded={isProfileOpen}
            onClick={() => setIsProfileOpen((prev) => !prev)}
            className="min-h-[44px] flex items-center gap-2 px-1.5 sm:px-2 rounded-[8px] hover:bg-[#F1F5F9] border border-transparent hover:border-[#E2E8F0] transition-colors"
          >
            <UserAvatar name={user?.name || user?.employeeId} src={user?.avatarUrl} size="sm" />
            <div className="hidden md:block text-left leading-tight">
              <p className="text-xs font-semibold text-[#0F172A] max-w-[140px] truncate">
                {user?.name || user?.employeeId}
              </p>
              <p className="text-[11px] text-[#5B6B7F] max-w-[140px] truncate">
                {user?.designation || role}
              </p>
            </div>
            <ChevronDown className="hidden md:block w-3.5 h-3.5 text-[#5B6B7F]" />
          </button>

          {isProfileOpen && (
            <div
              role="menu"
              className="absolute right-0 mt-1.5 w-60 rounded-[12px] bg-white border border-[#E2E8F0] shadow-soft-lg py-1.5 z-40"
            >
              <div className="px-3.5 py-2.5 border-b border-[#E2E8F0]">
                <div className="lg:hidden mb-2">
                  <BrandLogo
                    logoUrl={role === 'super_admin' ? null : companyBranding?.logoUrl}
                    companyName={role === 'super_admin' ? 'AtomSI' : companyBranding?.displayName}
                    variant="compact"
                  />
                </div>
                <p className="text-xs font-semibold text-[#0F172A] truncate">
                  {user?.name || user?.employeeId}
                </p>
                <p className="text-[11px] text-[#5B6B7F] truncate">
                  {user?.employeeId} • {user?.designation || role}
                </p>
              </div>

              {role !== 'super_admin' && role !== 'admin' && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onNavigate('profile');
                    setIsProfileOpen(false);
                  }}
                  className="w-full min-h-[44px] px-3.5 py-2 text-left text-[13px] font-medium text-[#0F172A] hover:bg-[#F1F5F9] flex items-center gap-2.5"
                >
                  <User className="w-4 h-4 text-[#5B6B7F]" />
                  <span>My Profile</span>
                </button>
              )}

              {role !== 'super_admin' && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onNavigate('settings');
                    setIsProfileOpen(false);
                  }}
                  className="w-full min-h-[44px] px-3.5 py-2 text-left text-[13px] font-medium text-[#0F172A] hover:bg-[#F1F5F9] flex items-center gap-2.5"
                >
                  <Settings className="w-4 h-4 text-[#5B6B7F]" />
                  <span>Settings</span>
                </button>
              )}

              <div className="my-1 border-t border-[#E2E8F0]" />

              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setIsProfileOpen(false);
                  void logout();
                }}
                className="w-full min-h-[44px] px-3.5 py-2 text-left text-[13px] font-semibold text-[#B91C1C] hover:bg-[#FEF2F2] flex items-center gap-2.5"
              >
                <LogOut className="w-4 h-4" />
                <span>Sign Out</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </header>
  );
};
