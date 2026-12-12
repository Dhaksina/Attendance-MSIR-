import React, { useState } from 'react';
import { AuthProvider, useAuth } from './context/AuthContext';
import { AttendanceProvider } from './context/AttendanceContext';
import { ClaimsProvider, useClaims } from './context/ClaimsContext';
import { MainLayout } from './layouts/MainLayout';
import { PageId } from './types';

// Pages
import { LoginPage } from './pages/LoginPage';
import { DashboardPage } from './pages/DashboardPage';
import { AttendancePage } from './pages/AttendancePage';
import { AttendanceHistoryPage } from './pages/AttendanceHistoryPage';
import { LeaveManagementPage } from './pages/LeaveManagementPage';
import { ProfilePage } from './pages/ProfilePage';
import { NotificationsPage } from './pages/NotificationsPage';
import { AdminDashboardPage } from './pages/AdminDashboardPage';
import { AdminApprovalsPage } from './pages/AdminApprovalsPage';
import { EmployeeManagementPage } from './pages/EmployeeManagementPage';
import { ManagerDashboardPage } from './pages/ManagerDashboardPage';
import { ReportsPage } from './pages/ReportsPage';
import { MonthlyAttendanceReportPage } from './pages/MonthlyAttendanceReportPage';
import { SettingsPage } from './pages/SettingsPage';
import { ClaimsPortalPage } from './pages/ClaimsPortalPage';
import { ClaimsSettingsPage } from './pages/ClaimsSettingsPage';
import { ErrorBoundary } from './components/common/ErrorBoundary';

const CLAIMS_ROUTE_IDS: PageId[] = ['claims', 'manager-claims', 'admin-claims', 'claims-settings'];

const AppContent: React.FC = () => {
  const { isAuthenticated, role } = useAuth();
  const { claimsEnabled } = useClaims();
  const [currentPage, setCurrentPage] = useState<PageId>(() => {
    try {
      const savedUser = localStorage.getItem('msir_user_profile');
      if (savedUser) {
        const parsed = JSON.parse(savedUser);
        if (parsed.role === 'admin') return 'admin-dashboard';
        if (parsed.role === 'manager') return 'manager-dashboard';
      }
    } catch {}
    return 'dashboard';
  });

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

  if (!isAuthenticated) {
    return (
      <LoginPage
        onSuccess={(targetRole) => {
          const activeRole = targetRole || role;
          if (activeRole === 'admin') setCurrentPage('admin-dashboard');
          else if (activeRole === 'manager') setCurrentPage('manager-dashboard');
          else setCurrentPage('dashboard');
        }}
      />
    );
  }

  const renderPage = () => {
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
        return <NotificationsPage />;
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
        return <ManagerDashboardPage onNavigate={setCurrentPage} />;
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
        return <ReportsPage onNavigate={setCurrentPage} />;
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
      {renderPage()}
    </MainLayout>
  );
};

export default function App() {
  return (
    <ErrorBoundary>
      <AuthProvider>
        <AttendanceProvider>
          <ClaimsProvider>
            <AppContent />
          </ClaimsProvider>
        </AttendanceProvider>
      </AuthProvider>
    </ErrorBoundary>
  );
}
