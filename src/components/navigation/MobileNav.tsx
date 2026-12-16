import React, { useState } from 'react';
import {
  LayoutDashboard,
  Clock,
  CalendarDays,
  User,
  Power,
  ShieldAlert,
  Users,
  BarChart3,
  Settings,
  X,
  CalendarCheck,
  Receipt,
  AlertCircle,
} from 'lucide-react';
import { PageId } from '../../types';
import { useAttendance } from '../../context/AttendanceContext';
import { useAuth } from '../../context/AuthContext';
import { useClaims } from '../../context/ClaimsContext';
import { BrandLogo } from '../common/BrandLogo';

interface MobileNavProps {
  currentPage: PageId;
  onNavigate: (page: PageId) => void;
}

export const MobileNav: React.FC<MobileNavProps> = ({ currentPage, onNavigate }) => {
  const { isCheckedIn, isCheckedOut, isTrackingLocation, checkIn, checkOut } = useAttendance();
  const { role, companyBranding } = useAuth();
  const { claimsEnabled } = useClaims();
  const [showMoreDrawer, setShowMoreDrawer] = useState<boolean>(false);
  const [actionError, setActionError] = useState<string | null>(null);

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

  return (
    <>
      {actionError && (
        <div className="lg:hidden fixed bottom-20 left-3 right-3 z-50 bg-red-50 border border-red-200 text-red-800 px-3.5 py-2.5 rounded-2xl shadow-soft-lg flex items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2 min-w-0">
            <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
            <span className="font-semibold truncate">{actionError}</span>
          </div>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="p-1 rounded-lg hover:bg-red-100 text-red-700 shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
      {/* Mobile Bottom Navigation Bar */}
      <nav className="lg:hidden fixed bottom-0 left-0 right-0 z-40 bg-white/95 backdrop-blur-md border-t border-[#E4EAF1] px-2 py-1.5 shadow-[0_-4px_20px_rgba(18,59,102,0.06)]">
        <div className="flex items-center justify-around relative">
          {/* Home */}
          <button
            onClick={() => onNavigate('dashboard')}
            className={`flex flex-col items-center justify-center py-1 px-2.5 rounded-xl transition-colors ${
              currentPage === 'dashboard' ? 'text-[#3D78C5]' : 'text-[#667085] hover:text-[#123B66]'
            }`}
          >
            <LayoutDashboard className="w-5 h-5" />
            <span className="text-[10px] font-semibold mt-0.5">Home</span>
          </button>

          {/* Attendance */}
          <button
            onClick={() => onNavigate('attendance')}
            className={`flex flex-col items-center justify-center py-1 px-2.5 rounded-xl transition-colors ${
              currentPage === 'attendance' ? 'text-[#3D78C5]' : 'text-[#667085] hover:text-[#123B66]'
            }`}
          >
            <Clock className="w-5 h-5" />
            <span className="text-[10px] font-semibold mt-0.5">Attend</span>
          </button>

          {/* Center Prominent Check In / Check Out Floating Action */}
          <div className="-mt-6 flex flex-col items-center">
            <button
              onClick={handleCenterAction}
              disabled={isTrackingLocation}
              className={`w-13 h-13 w-12 h-12 rounded-full flex items-center justify-center text-white shadow-soft-lg transform active:scale-95 transition-all duration-200 border-3 border-white disabled:opacity-60 ${
                !isCheckedIn
                  ? 'bg-gradient-to-tr from-[#123B66] to-[#3D78C5] ring-4 ring-brand-100'
                  : !isCheckedOut
                  ? 'bg-gradient-to-tr from-amber-600 to-amber-500 ring-4 ring-amber-100'
                  : 'bg-gradient-to-tr from-emerald-600 to-emerald-500 ring-4 ring-emerald-100'
              }`}
              title={
                !isCheckedIn ? 'Tap to Check In' : !isCheckedOut ? 'Tap to Check Out' : 'Day Completed'
              }
            >
              <Power className="w-6 h-6 stroke-[2.5]" />
            </button>
            <span className="text-[10px] font-bold text-[#123B66] mt-0.5">
              {!isCheckedIn ? 'Check In' : !isCheckedOut ? 'Check Out' : 'Done'}
            </span>
          </div>

          {/* Leave */}
          <button
            onClick={() => onNavigate('leave')}
            className={`flex flex-col items-center justify-center py-1 px-2.5 rounded-xl transition-colors ${
              currentPage === 'leave' ? 'text-[#3D78C5]' : 'text-[#667085] hover:text-[#123B66]'
            }`}
          >
            <CalendarDays className="w-5 h-5" />
            <span className="text-[10px] font-semibold mt-0.5">Leave</span>
          </button>

          {/* More Drawer Trigger */}
          <button
            onClick={() => setShowMoreDrawer(true)}
            className={`flex flex-col items-center justify-center py-1 px-2.5 rounded-xl transition-colors ${
              showMoreDrawer ||
              currentPage === 'profile' ||
              currentPage === 'admin-dashboard' ||
              currentPage === 'settings'
                ? 'text-[#3D78C5]'
                : 'text-[#667085] hover:text-[#123B66]'
            }`}
          >
            <User className="w-5 h-5" />
            <span className="text-[10px] font-semibold mt-0.5">More</span>
          </button>
        </div>
      </nav>

      {/* More / Additional Features Drawer */}
      {showMoreDrawer && (
        <div className="fixed inset-0 z-50 bg-black/40 backdrop-blur-sm flex flex-col justify-end animate-fade-in lg:hidden">
          <div className="bg-white rounded-t-3xl max-h-[80vh] overflow-y-auto p-5 pb-8 shadow-soft-xl border-t border-[#E4EAF1]">
            <div className="flex items-center justify-between pb-3 border-b border-[#E4EAF1]">
              <div className="flex items-center gap-2">
                <BrandLogo
                  logoUrl={role === 'super_admin' ? null : companyBranding?.logoUrl}
                  companyName={role === 'super_admin' ? 'AtomSI' : companyBranding?.displayName}
                  variant="compact"
                />
              </div>
              <button
                onClick={() => setShowMoreDrawer(false)}
                className="p-1 rounded-full bg-[#F8FAFC] text-[#667085] hover:bg-[#EAF2FB]"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="py-3">
              <div className="grid grid-cols-2 gap-2.5">
                <button
                  onClick={() => {
                    setShowMoreDrawer(false);
                    onNavigate('profile');
                  }}
                  className="flex items-center gap-3 p-3 rounded-xl border border-[#E4EAF1] bg-white hover:bg-[#EAF2FB] text-left transition-colors"
                >
                  <User className="w-5 h-5 text-[#3D78C5]" />
                  <div>
                    <p className="text-xs font-bold text-[#172033]">My Profile</p>
                    <p className="text-[10px] text-[#667085]">Personal details</p>
                  </div>
                </button>

                <button
                  onClick={() => {
                    setShowMoreDrawer(false);
                    onNavigate('attendance-history');
                  }}
                  className="flex items-center gap-3 p-3 rounded-xl border border-[#E4EAF1] bg-white hover:bg-[#EAF2FB] text-left transition-colors"
                >
                  <CalendarCheck className="w-5 h-5 text-[#3D78C5]" />
                  <div>
                    <p className="text-xs font-bold text-[#172033]">History</p>
                    <p className="text-[10px] text-[#667085]">Past records</p>
                  </div>
                </button>


                {role === 'admin' && (
                  <>
                    <button
                      onClick={() => {
                        setShowMoreDrawer(false);
                        onNavigate('admin-approvals');
                      }}
                      className="flex items-center gap-3 p-3 rounded-xl border border-amber-200 bg-amber-50/50 hover:bg-amber-100 text-left transition-colors"
                    >
                      <ShieldAlert className="w-5 h-5 text-amber-600" />
                      <div>
                        <p className="text-xs font-bold text-[#172033]">Approvals Hub</p>
                        <p className="text-[10px] text-amber-700">Missed attendance</p>
                      </div>
                    </button>

                    <button
                      onClick={() => {
                        setShowMoreDrawer(false);
                        onNavigate('admin-dashboard');
                      }}
                      className="flex items-center gap-3 p-3 rounded-xl border border-[#E4EAF1] bg-white hover:bg-[#EAF2FB] text-left transition-colors"
                    >
                      <ShieldAlert className="w-5 h-5 text-[#3D78C5]" />
                      <div>
                        <p className="text-xs font-bold text-[#172033]">HR Admin</p>
                        <p className="text-[10px] text-[#667085]">Management</p>
                      </div>
                    </button>

                    <button
                      onClick={() => {
                        setShowMoreDrawer(false);
                        onNavigate('employee-management');
                      }}
                      className="flex items-center gap-3 p-3 rounded-xl border border-[#E4EAF1] bg-white hover:bg-[#EAF2FB] text-left transition-colors"
                    >
                      <Users className="w-5 h-5 text-[#3D78C5]" />
                      <div>
                        <p className="text-xs font-bold text-[#172033]">Employees</p>
                        <p className="text-[10px] text-[#667085]">Directory</p>
                      </div>
                    </button>
                  </>
                )}

                {role === 'manager' && (
                  <>
                    <button
                      onClick={() => {
                        setShowMoreDrawer(false);
                        onNavigate('admin-approvals');
                      }}
                      className="flex items-center gap-3 p-3 rounded-xl border border-amber-200 bg-amber-50/50 hover:bg-amber-100 text-left transition-colors"
                    >
                      <ShieldAlert className="w-5 h-5 text-amber-600" />
                      <div>
                        <p className="text-xs font-bold text-[#172033]">Approvals Hub</p>
                        <p className="text-[10px] text-amber-700">Leave, reg &amp; Sunday</p>
                      </div>
                    </button>

                    <button
                      onClick={() => {
                        setShowMoreDrawer(false);
                        onNavigate('manager-dashboard');
                      }}
                      className="flex items-center gap-3 p-3 rounded-xl border border-[#E4EAF1] bg-white hover:bg-[#EAF2FB] text-left transition-colors"
                    >
                      <ShieldAlert className="w-5 h-5 text-[#3D78C5]" />
                      <div>
                        <p className="text-xs font-bold text-[#172033]">Manager Hub</p>
                        <p className="text-[10px] text-[#667085]">Team &amp; overview</p>
                      </div>
                    </button>

                    <button
                      onClick={() => {
                        setShowMoreDrawer(false);
                        onNavigate('manager-team');
                      }}
                      className="flex items-center gap-3 p-3 rounded-xl border border-[#E4EAF1] bg-white hover:bg-[#EAF2FB] text-left transition-colors"
                    >
                      <Users className="w-5 h-5 text-[#3D78C5]" />
                      <div>
                        <p className="text-xs font-bold text-[#172033]">Team Calendar</p>
                        <p className="text-[10px] text-[#667085]">Monthly attendance</p>
                      </div>
                    </button>
                  </>
                )}

                {(role === 'admin' || role === 'manager') && (
                  <button
                    onClick={() => {
                      setShowMoreDrawer(false);
                      onNavigate('reports');
                    }}
                    className="flex items-center gap-3 p-3 rounded-xl border border-[#E4EAF1] bg-white hover:bg-[#EAF2FB] text-left transition-colors"
                  >
                    <BarChart3 className="w-5 h-5 text-[#3D78C5]" />
                    <div>
                      <p className="text-xs font-bold text-[#172033]">Reports</p>
                      <p className="text-[10px] text-[#667085]">Exports & trends</p>
                    </div>
                  </button>
                )}

                {claimsEnabled && (
                  role === 'manager' ? (
                    <>
                      <button
                        onClick={() => {
                          setShowMoreDrawer(false);
                          onNavigate('manager-claims');
                        }}
                        className="flex items-center gap-3 p-3 rounded-xl border border-[#CBE0F7] bg-[#EAF2FB]/60 hover:bg-[#EAF2FB] text-left transition-colors"
                      >
                        <Receipt className="w-5 h-5 text-[#123B66]" />
                        <div>
                          <p className="text-xs font-bold text-[#172033]">Team Claims</p>
                          <p className="text-[10px] text-[#667085]">Approve team claims</p>
                        </div>
                      </button>
                      <button
                        onClick={() => {
                          setShowMoreDrawer(false);
                          onNavigate('claims');
                        }}
                        className="flex items-center gap-3 p-3 rounded-xl border border-[#CBE0F7] bg-[#EAF2FB]/60 hover:bg-[#EAF2FB] text-left transition-colors"
                      >
                        <Receipt className="w-5 h-5 text-[#3D78C5]" />
                        <div>
                          <p className="text-xs font-bold text-[#172033]">My Claims</p>
                          <p className="text-[10px] text-[#667085]">My expenses & advances</p>
                        </div>
                      </button>
                    </>
                  ) : role === 'admin' ? (
                    <>
                      <button
                        onClick={() => {
                          setShowMoreDrawer(false);
                          onNavigate('admin-claims');
                        }}
                        className="flex items-center gap-3 p-3 rounded-xl border border-[#CBE0F7] bg-[#EAF2FB]/60 hover:bg-[#EAF2FB] text-left transition-colors"
                      >
                        <Receipt className="w-5 h-5 text-[#123B66]" />
                        <div>
                          <p className="text-xs font-bold text-[#172033]">Claims</p>
                          <p className="text-[10px] text-[#667085]">Claims & advances</p>
                        </div>
                      </button>
                      <button
                        onClick={() => {
                          setShowMoreDrawer(false);
                          onNavigate('claims-settings');
                        }}
                        className="flex items-center gap-3 p-3 rounded-xl border border-[#CBE0F7] bg-[#EAF2FB]/60 hover:bg-[#EAF2FB] text-left transition-colors"
                      >
                        <Settings className="w-5 h-5 text-[#123B66]" />
                        <div>
                          <p className="text-xs font-bold text-[#172033]">Claims Settings</p>
                          <p className="text-[10px] text-[#667085]">Caps & rules</p>
                        </div>
                      </button>
                    </>
                  ) : (
                    <button
                      onClick={() => {
                        setShowMoreDrawer(false);
                        onNavigate('claims');
                      }}
                      className="flex items-center gap-3 p-3 rounded-xl border border-[#CBE0F7] bg-[#EAF2FB]/60 hover:bg-[#EAF2FB] text-left transition-colors"
                    >
                      <Receipt className="w-5 h-5 text-[#123B66]" />
                      <div>
                        <p className="text-xs font-bold text-[#172033]">Claims</p>
                        <p className="text-[10px] text-[#667085]">Expense claims</p>
                      </div>
                    </button>
                  )
                )}

                <button
                  onClick={() => {
                    setShowMoreDrawer(false);
                    onNavigate('settings');
                  }}
                  className="flex items-center gap-3 p-3 rounded-xl border border-[#E4EAF1] bg-white hover:bg-[#EAF2FB] text-left transition-colors col-span-2"
                >
                  <Settings className="w-5 h-5 text-[#3D78C5]" />
                  <div>
                    <p className="text-xs font-bold text-[#172033]">Settings</p>
                    <p className="text-[10px] text-[#667085]">Policy, preferences and security</p>
                  </div>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
