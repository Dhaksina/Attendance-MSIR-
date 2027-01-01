import type { LucideIcon } from 'lucide-react';
import {
  BarChart3,
  Building2,
  CalendarCheck,
  CalendarDays,
  Clock,
  CreditCard,
  FileCheck2,
  FileSpreadsheet,
  FileText,
  HardDrive,
  Layers,
  LayoutDashboard,
  Receipt,
  Settings,
  ShieldAlert,
  Sliders,
  User,
  Users,
} from 'lucide-react';
import { PageId, UserRole } from '../types';
import type { SaasPortalTab } from '../components/saas/SaasBillingTabs';

export type SettingsTabTarget = 'profile' | 'billing' | 'storage' | 'leave-policy';

export interface NavItemConfig {
  id: string;
  pageId: PageId;
  label: string;
  shortLabel?: string;
  icon: LucideIcon;
  badgeKey?: 'adminApprovals' | 'adminClaims' | 'managerApprovals' | 'managerClaims';
  requiresClaims?: boolean;
  saasTab?: SaasPortalTab;
  settingsTab?: SettingsTabTarget;
}

export interface NavGroupConfig {
  id: string;
  label: string;
  roleTag?: string;
  items: NavItemConfig[];
}

export interface NavBadges {
  adminApprovals?: number;
  adminClaims?: number;
  managerApprovals?: number;
  managerClaims?: number;
}

export const SAAS_TAB_EVENT = 'atomsi:saas-tab-change';
export const SETTINGS_TAB_EVENT = 'atomsi:settings-tab-change';

export function dispatchSaasTab(tab: SaasPortalTab): void {
  if (typeof window === 'undefined') return;
  try {
    sessionStorage.setItem('aten_saas_tab', tab);
  } catch {}
  window.dispatchEvent(new CustomEvent(SAAS_TAB_EVENT, { detail: tab }));
}

export function dispatchSettingsTab(tab: SettingsTabTarget): void {
  if (typeof window === 'undefined') return;
  try {
    sessionStorage.setItem('aten_settings_tab', tab);
  } catch {}
  window.dispatchEvent(new CustomEvent(SETTINGS_TAB_EVENT, { detail: tab }));
}

export function getActiveSaasTab(): SaasPortalTab {
  if (typeof window === 'undefined') return 'companies';
  try {
    const val = sessionStorage.getItem('aten_saas_tab') as SaasPortalTab | null;
    if (
      val === 'companies' ||
      val === 'billing-dashboard' ||
      val === 'plans' ||
      val === 'invoices' ||
      val === 'billing-config' ||
      val === 'storage' ||
      val === 'leave-governance'
    ) {
      return val;
    }
  } catch {}
  return 'companies';
}

export function getActiveSettingsTab(): SettingsTabTarget {
  if (typeof window === 'undefined') return 'profile';
  try {
    const val = sessionStorage.getItem('aten_settings_tab');
    if (val === 'billing' || val === 'storage' || val === 'profile') {
      return val;
    }
  } catch {}
  return 'profile';
}

export function getNavigationGroupsForRole(role: UserRole, claimsEnabled: boolean): NavGroupConfig[] {
  const filterByEntitlement = (items: NavItemConfig[]) =>
    items.filter((item) => !item.requiresClaims || claimsEnabled);

  if (role === 'super_admin') {
    return [
      {
        id: 'saas-platform',
        label: 'Platform',
        roleTag: 'Super Admin',
        items: [
          {
            id: 'saas-overview',
            pageId: 'super-admin-dashboard',
            saasTab: 'billing-dashboard',
            label: 'Platform Overview',
            shortLabel: 'Overview',
            icon: LayoutDashboard,
          },
          {
            id: 'saas-companies',
            pageId: 'super-admin-dashboard',
            saasTab: 'companies',
            label: 'Companies & Tenants',
            shortLabel: 'Companies',
            icon: Building2,
          },
          {
            id: 'saas-storage',
            pageId: 'super-admin-dashboard',
            saasTab: 'storage',
            label: 'Storage Management',
            shortLabel: 'Storage',
            icon: HardDrive,
          },
          {
            id: 'saas-leave-governance',
            pageId: 'super-admin-dashboard',
            saasTab: 'leave-governance',
            label: 'Leave Governance',
            shortLabel: 'Leave Gov',
            icon: CalendarCheck,
          },
        ],
      },
      {
        id: 'saas-commercial',
        label: 'Commercial & Billing',
        items: [
          {
            id: 'saas-plans',
            pageId: 'super-admin-dashboard',
            saasTab: 'plans',
            label: 'Subscription Plans',
            shortLabel: 'Plans',
            icon: Layers,
          },
          {
            id: 'saas-invoices',
            pageId: 'super-admin-dashboard',
            saasTab: 'invoices',
            label: 'Invoices & Payments',
            shortLabel: 'Invoices',
            icon: FileText,
          },
          {
            id: 'saas-config',
            pageId: 'super-admin-dashboard',
            saasTab: 'billing-config',
            label: 'Billing Configuration',
            shortLabel: 'Config',
            icon: Settings,
          },
        ],
      },
    ];
  }

  if (role === 'admin') {
    const groups: NavGroupConfig[] = [
      {
        id: 'admin-overview',
        label: 'Overview',
        roleTag: 'HR Admin',
        items: [
          {
            id: 'admin-dashboard',
            pageId: 'admin-dashboard',
            label: 'Admin Overview',
            shortLabel: 'Overview',
            icon: ShieldAlert,
          },
          {
            id: 'admin-approvals',
            pageId: 'admin-approvals',
            label: 'Approvals Hub',
            shortLabel: 'Approvals',
            icon: FileCheck2,
            badgeKey: 'adminApprovals',
          },
        ],
      },
      {
        id: 'admin-workforce',
        label: 'Workforce & Reports',
        items: [
          {
            id: 'employee-management',
            pageId: 'employee-management',
            label: 'Employees',
            shortLabel: 'Employees',
            icon: Users,
          },
          {
            id: 'monthly-reports',
            pageId: 'monthly-reports',
            label: 'Monthly Reports',
            shortLabel: 'Reports',
            icon: FileSpreadsheet,
          },
          {
            id: 'reports',
            pageId: 'reports',
            label: 'Reports & Analytics',
            shortLabel: 'Analytics',
            icon: BarChart3,
          },
        ],
      },
    ];

    if (claimsEnabled) {
      groups.push({
        id: 'admin-claims-group',
        label: 'Claims & Finance',
        items: [
          {
            id: 'admin-claims',
            pageId: 'admin-claims',
            label: 'Claims & Advances',
            shortLabel: 'Claims',
            icon: Receipt,
            requiresClaims: true,
            badgeKey: 'adminClaims',
          },
          {
            id: 'claims-settings',
            pageId: 'claims-settings',
            label: 'Claims Settings',
            shortLabel: 'Claims Rules',
            icon: Sliders,
            requiresClaims: true,
          },
        ],
      });
    }

    groups.push({
      id: 'admin-org',
      label: 'Organization',
      items: [
        {
          id: 'admin-billing',
          pageId: 'settings',
          settingsTab: 'billing',
          label: 'Billing & Usage',
          shortLabel: 'Billing',
          icon: CreditCard,
        },
        {
          id: 'admin-storage',
          pageId: 'settings',
          settingsTab: 'storage',
          label: 'Storage Management',
          shortLabel: 'Storage',
          icon: HardDrive,
        },
        {
          id: 'admin-settings',
          pageId: 'settings',
          settingsTab: 'profile',
          label: 'Organization Settings',
          shortLabel: 'Settings',
          icon: Settings,
        },
      ],
    });

    return groups;
  }

  if (role === 'manager') {
    return [
      {
        id: 'manager-team-group',
        label: 'My Team',
        roleTag: 'Approver',
        items: filterByEntitlement([
          {
            id: 'manager-dashboard',
            pageId: 'manager-dashboard',
            label: 'Manager Dashboard',
            shortLabel: 'Overview',
            icon: LayoutDashboard,
          },
          {
            id: 'manager-approvals',
            pageId: 'admin-approvals',
            label: 'Approvals Hub',
            shortLabel: 'Approvals',
            icon: FileCheck2,
            badgeKey: 'managerApprovals',
          },
          {
            id: 'manager-team',
            pageId: 'manager-team',
            label: 'Team Attendance',
            shortLabel: 'Team',
            icon: Users,
          },
          {
            id: 'manager-claims',
            pageId: 'manager-claims',
            label: 'Team Claims',
            shortLabel: 'Team Claims',
            icon: Receipt,
            requiresClaims: true,
            badgeKey: 'managerClaims',
          },
          {
            id: 'manager-reports',
            pageId: 'reports',
            label: 'Team Reports',
            shortLabel: 'Reports',
            icon: BarChart3,
          },
        ]),
      },
      {
        id: 'manager-self-group',
        label: 'My Workspace',
        roleTag: 'Self Service',
        items: filterByEntitlement([
          {
            id: 'attendance',
            pageId: 'attendance',
            label: 'Personal Attendance',
            shortLabel: 'Attend',
            icon: Clock,
          },
          {
            id: 'attendance-history',
            pageId: 'attendance-history',
            label: 'Attendance History',
            icon: CalendarCheck,
          },
          {
            id: 'leave',
            pageId: 'leave',
            label: 'Leave Management',
            shortLabel: 'Leave',
            icon: CalendarDays,
          },
          {
            id: 'claims',
            pageId: 'claims',
            label: 'My Claims & Advances',
            shortLabel: 'My Claims',
            icon: Receipt,
            requiresClaims: true,
          },
          {
            id: 'profile',
            pageId: 'profile',
            label: 'Profile',
            icon: User,
          },
          {
            id: 'settings',
            pageId: 'settings',
            label: 'Settings',
            icon: Settings,
          },
        ]),
      },
    ];
  }

  // Employee role
  return [
    {
      id: 'employee-workspace',
      label: 'Employee Portal',
      items: filterByEntitlement([
        {
          id: 'dashboard',
          pageId: 'dashboard',
          label: 'Dashboard',
          shortLabel: 'Home',
          icon: LayoutDashboard,
        },
        {
          id: 'attendance',
          pageId: 'attendance',
          label: 'Attendance',
          shortLabel: 'Attend',
          icon: Clock,
        },
        {
          id: 'attendance-history',
          pageId: 'attendance-history',
          label: 'Attendance History',
          icon: CalendarCheck,
        },
        {
          id: 'leave',
          pageId: 'leave',
          label: 'Leave Management',
          shortLabel: 'Leave',
          icon: CalendarDays,
        },
        {
          id: 'claims',
          pageId: 'claims',
          label: 'Claims & Reimbursements',
          shortLabel: 'Claims',
          icon: Receipt,
          requiresClaims: true,
        },
        {
          id: 'profile',
          pageId: 'profile',
          label: 'Profile',
          icon: User,
        },
        {
          id: 'settings',
          pageId: 'settings',
          label: 'Settings',
          icon: Settings,
        },
      ]),
    },
  ];
}

export function isNavItemActive(
  item: NavItemConfig,
  currentPage: PageId,
  activeSaasTab: SaasPortalTab,
  activeSettingsTab: SettingsTabTarget
): boolean {
  if (item.saasTab) {
    return currentPage === 'super-admin-dashboard' && activeSaasTab === item.saasTab;
  }
  if (item.settingsTab && currentPage === 'settings') {
    return activeSettingsTab === item.settingsTab;
  }
  return currentPage === item.pageId;
}

export function getPageMeta(
  page: PageId,
  role: UserRole,
  activeSaasTab?: SaasPortalTab,
  activeSettingsTab?: SettingsTabTarget
): { title: string; group: string } {
  if (page === 'notifications') {
    return { title: 'Notifications', group: role === 'super_admin' ? 'Platform' : 'Workspace' };
  }

  if (role === 'super_admin' || page === 'super-admin-dashboard') {
    switch (activeSaasTab) {
      case 'billing-dashboard':
        return { title: 'Platform Overview', group: 'Platform' };
      case 'storage':
        return { title: 'Storage Management', group: 'Platform' };
      case 'leave-governance':
        return { title: 'Leave Governance', group: 'Platform' };
      case 'plans':
        return { title: 'Subscription Plans', group: 'Commercial & Billing' };
      case 'invoices':
        return { title: 'Invoices & Payments', group: 'Commercial & Billing' };
      case 'billing-config':
        return { title: 'Billing Configuration', group: 'Commercial & Billing' };
      default:
        return { title: 'Companies & Tenants', group: 'Platform' };
    }
  }

  if (page === 'settings' && role === 'admin') {
    if (activeSettingsTab === 'billing') return { title: 'Billing & Usage', group: 'Organization' };
    if (activeSettingsTab === 'storage') return { title: 'Storage Management', group: 'Organization' };
    return { title: 'Organization Settings', group: 'Organization' };
  }

  switch (page) {
    case 'dashboard':
      return { title: 'Employee Dashboard', group: 'Employee Portal' };
    case 'attendance':
      return { title: 'Attendance', group: role === 'manager' ? 'My Workspace' : 'Employee Portal' };
    case 'attendance-history':
      return { title: 'Attendance History', group: role === 'manager' ? 'My Workspace' : 'Employee Portal' };
    case 'leave':
      return { title: 'Leave Management', group: role === 'manager' ? 'My Workspace' : 'Employee Portal' };
    case 'profile':
      return { title: 'Profile', group: role === 'manager' ? 'My Workspace' : 'Employee Portal' };
    case 'manager-dashboard':
      return { title: 'Manager Dashboard', group: 'My Team' };
    case 'manager-team':
      return { title: 'Team Attendance', group: 'My Team' };
    case 'admin-dashboard':
      return { title: 'HR Executive Dashboard', group: 'Overview' };
    case 'admin-approvals':
      return { title: 'Approvals Hub', group: role === 'manager' ? 'My Team' : 'Overview' };
    case 'employee-management':
      return { title: 'Employee Directory', group: 'Workforce' };
    case 'monthly-reports':
      return { title: 'Monthly Reports', group: 'Workforce' };
    case 'claims':
      return { title: 'Claims & Reimbursements', group: role === 'manager' ? 'My Workspace' : 'Employee Portal' };
    case 'manager-claims':
      return { title: 'Team Claims', group: 'My Team' };
    case 'admin-claims':
      return { title: 'Claims & Advances', group: 'Claims & Finance' };
    case 'claims-settings':
      return { title: 'Claims Settings', group: 'Claims & Finance' };
    case 'reports':
      return { title: 'Reports & Analytics', group: role === 'manager' ? 'My Team' : 'Workforce' };
    case 'settings':
      return { title: 'Settings', group: 'Workspace' };
    default:
      return { title: 'Workspace', group: 'AtomSI' };
  }
}

export function getRoleMobileBarItems(role: UserRole): {
  mode: 'with-fab' | 'five-tab';
  items: NavItemConfig[];
} {
  if (role === 'super_admin') {
    return {
      mode: 'five-tab',
      items: [
        { id: 'm-saas-co', pageId: 'super-admin-dashboard', saasTab: 'companies', label: 'Companies', icon: Building2 },
        { id: 'm-saas-bill', pageId: 'super-admin-dashboard', saasTab: 'billing-dashboard', label: 'Billing', icon: LayoutDashboard },
        { id: 'm-saas-plans', pageId: 'super-admin-dashboard', saasTab: 'plans', label: 'Plans', icon: Layers },
        { id: 'm-saas-inv', pageId: 'super-admin-dashboard', saasTab: 'invoices', label: 'Invoices', icon: FileText },
        { id: 'm-saas-cfg', pageId: 'super-admin-dashboard', saasTab: 'billing-config', label: 'Config', icon: Settings },
      ],
    };
  }

  if (role === 'admin') {
    return {
      mode: 'five-tab',
      items: [
        { id: 'm-adm-ov', pageId: 'admin-dashboard', label: 'Overview', icon: ShieldAlert },
        { id: 'm-adm-app', pageId: 'admin-approvals', label: 'Approvals', icon: FileCheck2, badgeKey: 'adminApprovals' },
        { id: 'm-adm-emp', pageId: 'employee-management', label: 'Employees', icon: Users },
        { id: 'm-adm-rep', pageId: 'monthly-reports', label: 'Reports', icon: FileSpreadsheet },
        { id: 'm-adm-set', pageId: 'settings', settingsTab: 'profile', label: 'Settings', icon: Settings },
      ],
    };
  }

  if (role === 'manager') {
    return {
      mode: 'with-fab',
      items: [
        { id: 'm-mgr-ov', pageId: 'manager-dashboard', label: 'Overview', icon: LayoutDashboard },
        { id: 'm-mgr-app', pageId: 'admin-approvals', label: 'Approvals', icon: FileCheck2, badgeKey: 'managerApprovals' },
        { id: 'm-mgr-team', pageId: 'manager-team', label: 'Team', icon: Users },
      ],
    };
  }

  return {
    mode: 'with-fab',
    items: [
      { id: 'm-emp-home', pageId: 'dashboard', label: 'Home', icon: LayoutDashboard },
      { id: 'm-emp-att', pageId: 'attendance', label: 'Attend', icon: Clock },
      { id: 'm-emp-leave', pageId: 'leave', label: 'Leave', icon: CalendarDays },
    ],
  };
}
