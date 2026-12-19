import React, { useState } from 'react';
import { AuthProvider, useAuth } from './context/AuthContext';
import { NotificationProvider } from './context/NotificationContext';
import { AttendanceProvider } from './context/AttendanceContext';
import { ClaimsProvider, useClaims } from './context/ClaimsContext';
import { MainLayout } from './layouts/MainLayout';
import { ForcePasswordChangeModal } from './components/auth/ForcePasswordChangeModal';
import { PageId } from './types';

// Eagerly loaded shell & unauthenticated entry
import { LoginPage } from './pages/LoginPage';
import { ErrorBoundary } from './components/common/ErrorBoundary';

const lazyRouteResetters = new Set<() => void>();

function lazyNamed<T extends Record<string, React.ComponentType<any>>, K extends keyof T>(
  loader: () => Promise<T>,
  exportName: K
): React.FC<React.ComponentProps<T[K]>> {
  const makeLazy = () =>
    React.lazy(() => loader().then((mod) => ({ default: mod[exportName] })));
  let CurrentLazy = makeLazy();
  lazyRouteResetters.add(() => {
    CurrentLazy = makeLazy();
  });
  return function LazyRouteWrapper(props: React.ComponentProps<T[K]>) {
    return <CurrentLazy {...props} />;
  };
}

// Lazily loaded authenticated routes (15 pages)
const DashboardPage = lazyNamed(() => import('./pages/DashboardPage'), 'DashboardPage');
const AttendancePage = lazyNamed(() => import('./pages/AttendancePage'), 'AttendancePage');
const AttendanceHistoryPage = lazyNamed(() => import('./pages/AttendanceHistoryPage'), 'AttendanceHistoryPage');
const LeaveManagementPage = lazyNamed(() => import('./pages/LeaveManagementPage'), 'LeaveManagementPage');
const ProfilePage = lazyNamed(() => import('./pages/ProfilePage'), 'ProfilePage');
const NotificationsPage = lazyNamed(() => import('./pages/NotificationsPage'), 'NotificationsPage');
const AdminDashboardPage = lazyNamed(() => import('./pages/AdminDashboardPage'), 'AdminDashboardPage');
const AdminApprovalsPage = lazyNamed(() => import('./pages/AdminApprovalsPage'), 'AdminApprovalsPage');
const EmployeeManagementPage = lazyNamed(() => import('./pages/EmployeeManagementPage'), 'EmployeeManagementPage');
const ManagerDashboardPage = lazyNamed(() => import('./pages/ManagerDashboardPage'), 'ManagerDashboardPage');
const ReportsPage = lazyNamed(() => import('./pages/ReportsPage'), 'ReportsPage');
const MonthlyAttendanceReportPage = lazyNamed(
  () => import('./pages/MonthlyAttendanceReportPage'),
  'MonthlyAttendanceReportPage'
);
const SettingsPage = lazyNamed(() => import('./pages/SettingsPage'), 'SettingsPage');
const ClaimsPortalPage = lazyNamed(() => import('./pages/ClaimsPortalPage'), 'ClaimsPortalPage');
const ClaimsSettingsPage = lazyNamed(() => import('./pages/ClaimsSettingsPage'), 'ClaimsSettingsPage');
const SuperAdminDashboardPage = lazyNamed(
  () => import('./pages/SuperAdminDashboardPage'),
  'SuperAdminDashboardPage'
);
const CompanyBillingPage = lazyNamed(
  () => import('./pages/CompanyBillingPage'),
  'CompanyBillingPage'
);

const RouteLoadingFallback: React.FC = () => (
  <div className="min-h-[50vh] w-full flex items-center justify-center p-6">
    <div className="text-center space-y-2">
      <div className="w-7 h-7 border-4 border-[#123B66] border-t-transparent rounded-full animate-spin mx-auto" />
      <p className="text-xs font-bold text-[#667085]">Loading module...</p>
    </div>
  </div>
);

const CLAIMS_ROUTE_IDS: PageId[] = ['claims', 'manager-claims', 'admin-claims', 'claims-settings'];

const AppContent: React.FC = () => {
  const { isAuthenticated, isAuthInitializing, mustChangePassword, role, restrictedBillingOnly } = useAuth();
  const { claimsEnabled } = useClaims();
  const [currentPage, setCurrentPage] = useState<PageId>('dashboard');

  React.useEffect(() => {
    if (!claimsEnabled && CLAIMS_ROUTE_IDS.includes(currentPage)) {
      setCurrentPage(
        role === 'admin'
          ? 'admin-dashboard'
          : role === 'manager'
            ? 'manager-dashboard'
            : 'dashboard'
      );
      return;
    }

    if (role === 'super_admin') {
      if (currentPage !== 'super-admin-dashboard' && currentPage !== 'notifications') {
        setCurrentPage('super-admin-dashboard');
      }
      return;
    }

    if (
      role === 'admin' &&
      (currentPage === 'dashboard' ||
        currentPage === 'attendance' ||
        currentPage === 'attendance-history' ||
        currentPage === 'leave' ||
        currentPage === 'profile' ||
        currentPage === 'claims' ||
        currentPage === 'manager-claims')
    ) {
      setCurrentPage('admin-dashboard');
    } else if (role === 'manager' && currentPage === 'dashboard') {
      setCurrentPage('manager-dashboard');
    }
  }, [role, currentPage, claimsEnabled]);

  if (isAuthInitializing) {
    return (
      <div className="min-h-screen w-full bg-[#F8FAFC] flex items-center justify-center">
        <div className="text-center space-y-2">
          <div className="w-8 h-8 border-4 border-[#123B66] border-t-transparent rounded-full animate-spin mx-auto" />
          <p className="text-xs font-bold text-[#667085]">Verifying authenticated session...</p>
        </div>
      </div>
    );
  }

  if (!isAuthenticated) {
    return (
      <LoginPage
        onSuccess={(targetRole) => {
          const activeRole = targetRole || role;
          if (activeRole === 'super_admin') setCurrentPage('super-admin-dashboard');
          else if (activeRole === 'admin') setCurrentPage('admin-dashboard');
          else if (activeRole === 'manager') setCurrentPage('manager-dashboard');
          else setCurrentPage('dashboard');
        }}
      />
    );
  }

  if (mustChangePassword) {
    return <ForcePasswordChangeModal />;
  }

  if (restrictedBillingOnly) {
    return (
      <React.Suspense fallback={<RouteLoadingFallback />}>
        <CompanyBillingPage restrictedMode />
      </React.Suspense>
    );
  }

  const renderPage = () => {
    if (role === 'super_admin') {
      if (currentPage === 'notifications') {
        return <NotificationsPage onNavigate={setCurrentPage} />;
      }
      return <SuperAdminDashboardPage />;
    }

    switch (currentPage) {
      case 'dashboard':
        return <DashboardPage onNavigate={setCurrentPage} />;
      case 'attendance':
        return <AttendancePage />;
      case 'attendance-history':
        return <AttendanceHistoryPage />;
      case 'leave':
        return <LeaveManagementPage />;
      case 'profile':
        return <ProfilePage onNavigate={setCurrentPage} />;
      case 'notifications':
        return <NotificationsPage onNavigate={setCurrentPage} />;
      case 'admin-dashboard':
        return role === 'admin' ? (
          <AdminDashboardPage onNavigate={setCurrentPage} />
        ) : role === 'manager' ? (
          <ManagerDashboardPage onNavigate={setCurrentPage} />
        ) : (
          <DashboardPage onNavigate={setCurrentPage} />
        );
      case 'admin-approvals':
        return role === 'admin' ? (
          <AdminApprovalsPage />
        ) : role === 'manager' ? (
          <ManagerDashboardPage onNavigate={setCurrentPage} initialTab="approvals" />
        ) : (
          <DashboardPage onNavigate={setCurrentPage} />
        );
      case 'manager-dashboard':
        return role === 'manager' ? (
          <ManagerDashboardPage onNavigate={setCurrentPage} />
        ) : role === 'admin' ? (
          <AdminDashboardPage onNavigate={setCurrentPage} />
        ) : (
          <DashboardPage onNavigate={setCurrentPage} />
        );
      case 'manager-team':
        return role === 'manager' ? (
          <ManagerDashboardPage onNavigate={setCurrentPage} initialTab="attendance" />
        ) : role === 'admin' ? (
          <AdminDashboardPage onNavigate={setCurrentPage} />
        ) : (
          <DashboardPage onNavigate={setCurrentPage} />
        );
      case 'employee-management':
        return role === 'admin' ? (
          <EmployeeManagementPage />
        ) : (
          <DashboardPage onNavigate={setCurrentPage} />
        );
      case 'monthly-reports':
        return role === 'admin' ? (
          <MonthlyAttendanceReportPage onNavigate={setCurrentPage} />
        ) : role === 'manager' ? (
          <ManagerDashboardPage onNavigate={setCurrentPage} />
        ) : (
          <DashboardPage onNavigate={setCurrentPage} />
        );
      case 'reports':
        return role === 'admin' || role === 'manager' ? (
          <ReportsPage onNavigate={setCurrentPage} />
        ) : (
          <DashboardPage onNavigate={setCurrentPage} />
        );
      case 'claims':
        return claimsEnabled && role !== 'admin' ? (
          <ClaimsPortalPage portalMode="employee" onNavigate={setCurrentPage} />
        ) : (
          <DashboardPage onNavigate={setCurrentPage} />
        );
      case 'manager-claims':
        return claimsEnabled && role === 'manager' ? (
          <ClaimsPortalPage portalMode="manager" onNavigate={setCurrentPage} />
        ) : role === 'admin' ? (
          <AdminDashboardPage onNavigate={setCurrentPage} />
        ) : (
          <DashboardPage onNavigate={setCurrentPage} />
        );
      case 'admin-claims':
        return claimsEnabled && role === 'admin' ? (
          <ClaimsPortalPage portalMode="admin" onNavigate={setCurrentPage} />
        ) : role === 'manager' ? (
          <ManagerDashboardPage onNavigate={setCurrentPage} />
        ) : (
          <DashboardPage onNavigate={setCurrentPage} />
        );
      case 'claims-settings':
        return claimsEnabled && role === 'admin' ? (
          <ClaimsSettingsPage />
        ) : role === 'manager' ? (
          <ManagerDashboardPage onNavigate={setCurrentPage} />
        ) : (
          <DashboardPage onNavigate={setCurrentPage} />
        );
      case 'settings':
        return <SettingsPage />;
      default:
        return role === 'admin' ? (
          <AdminDashboardPage onNavigate={setCurrentPage} />
        ) : role === 'manager' ? (
          <ManagerDashboardPage onNavigate={setCurrentPage} />
        ) : (
          <DashboardPage onNavigate={setCurrentPage} />
        );
    }
  };

  return (
    <MainLayout currentPage={currentPage} onNavigate={setCurrentPage}>
      <ErrorBoundary
        key={currentPage}
        title="Unable to load page"
        onRetry={() => lazyRouteResetters.forEach((reset) => reset())}
      >
        <React.Suspense fallback={<RouteLoadingFallback />}>
          {renderPage()}
        </React.Suspense>
      </ErrorBoundary>
    </MainLayout>
  );
};

export default function App() {
  return (
    <ErrorBoundary>
      <AuthProvider>
        <NotificationProvider>
          <AttendanceProvider>
            <ClaimsProvider>
              <AppContent />
            </ClaimsProvider>
          </AttendanceProvider>
        </NotificationProvider>
      </AuthProvider>
    </ErrorBoundary>
  );
}
