import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import {
  browserLocalPersistence,
  browserSessionPersistence,
  onIdTokenChanged,
  setPersistence,
  signInWithCustomToken,
  signOut,
  User,
} from 'firebase/auth';
import { doc, getDoc } from 'firebase/firestore';
import { getFirebaseAuth, getFirestoreDb } from '../lib/firebase';
import { changeOwnPasswordApi, loginWithIdPasswordApi, updateOwnProfileApi } from '../services/authApi';
import { UserProfile, UserRole } from '../types';
import { CompanyBrandingInfo, resolveCompanyLogoDownloadUrl } from '../utils/brandingValidation';

// Purge all legacy insecure client caches from previous versions
const LEGACY_KEYS = [
  'msir_employees_directory',
  'msir_employee_leave_balances',
  'msir_attendance_history',
  'msir_leave_requests',
  'msir_regularization_requests',
  'msir_custom_avatars',
  'msir_auth_session',
  'msir_user_profile',
  'msir_firebase_config',
  'msir_supabase_config',
  'msir_active_db_provider',
];

try {
  if (typeof window !== 'undefined') {
    LEGACY_KEYS.forEach((k) => localStorage.removeItem(k));
  }
} catch {}

interface LoginParams {
  companyCode: string;
  loginId: string;
  password: string;
  rememberMe?: boolean;
}

interface AuthContextType {
  user: UserProfile | null;
  role: UserRole;
  companyId: string | null;
  companyStatus: string;
  restrictedBillingOnly: boolean;
  companyBranding: CompanyBrandingInfo | null;
  isAuthenticated: boolean;
  isAuthInitializing: boolean;
  mustChangePassword: boolean;
  login: (params: LoginParams) => Promise<{ role: UserRole; mustChangePassword: boolean }>;
  logout: () => Promise<void>;
  changeOwnPassword: (currentPassword: string, newPassword: string) => Promise<void>;
  updateUserProfile: (data: Partial<Pick<UserProfile, 'phone' | 'email' | 'avatarUrl'>>) => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<UserProfile | null>(null);
  const [role, setRole] = useState<UserRole>('employee');
  const [companyId, setCompanyId] = useState<string | null>(null);
  const [companyStatus, setCompanyStatus] = useState<string>('Active');
  const [companyBranding, setCompanyBranding] = useState<CompanyBrandingInfo | null>(null);
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(false);
  const [isAuthInitializing, setIsAuthInitializing] = useState<boolean>(true);
  const [mustChangePassword, setMustChangePassword] = useState<boolean>(false);

  const hydrateFromFirebaseUser = useCallback(async (fbUser: User | null) => {
    if (!fbUser) {
      setUser(null);
      setRole('employee');
      setCompanyId(null);
      setCompanyStatus('Active');
      setCompanyBranding(null);
      setIsAuthenticated(false);
      setMustChangePassword(false);
      setIsAuthInitializing(false);
      if (typeof document !== 'undefined') {
        document.title = 'AtomSI | Attendance & Workforce Suite';
      }
      return;
    }

    try {
      const tokenResult = await fbUser.getIdTokenResult(true);
      const claims = tokenResult.claims as Record<string, any>;
      const claimCompanyId = typeof claims.companyId === 'string' ? claims.companyId : '';
      const claimEmployeeId = typeof claims.employeeId === 'string' ? claims.employeeId : '';
      const claimSuperAdminId = typeof claims.superAdminId === 'string' ? claims.superAdminId : '';
      const claimRole = claims.role as UserRole;

      if (claimRole === 'super_admin' && claimSuperAdminId) {
        const saProfile: UserProfile = {
          id: claimSuperAdminId,
          companyId: '__PLATFORM__',
          authUid: fbUser.uid,
          name: fbUser.displayName || claimSuperAdminId,
          employeeId: claimSuperAdminId,
          designation: 'Platform Super Admin',
          department: 'Platform',
          email: '',
          phone: '',
          avatarUrl: '/avatar-placeholder.svg',
          joiningDate: '',
          manager: '',
          shift: '',
          workLocation: '',
          role: 'super_admin',
          status: 'Active',
        };
        setUser(saProfile);
        setRole('super_admin');
        setCompanyId(null);
        setCompanyStatus('Active');
        setCompanyBranding(null);
        setMustChangePassword(Boolean(claims.mustChangePassword));
        setIsAuthenticated(true);
        setIsAuthInitializing(false);
        if (typeof document !== 'undefined') {
          document.title = 'AtomSI | Platform Super Admin';
        }
        return;
      }

      if (
        !claimCompanyId ||
        !claimEmployeeId ||
        !['admin', 'manager', 'employee'].includes(claimRole)
      ) {
        const auth = getFirebaseAuth();
        if (auth) await signOut(auth);
        setIsAuthInitializing(false);
        return;
      }

      const db = getFirestoreDb();
      if (!db) {
        setIsAuthInitializing(false);
        return;
      }

      const empRef = doc(db, 'companies', claimCompanyId, 'employees', claimEmployeeId);
      const empSnap = await getDoc(empRef);

      if (!empSnap.exists()) {
        const auth = getFirebaseAuth();
        if (auth) await signOut(auth);
        setIsAuthInitializing(false);
        return;
      }

      const empData = empSnap.data() as Record<string, any>;
      if (empData.status === 'Inactive' || empData.authUid !== fbUser.uid) {
        const auth = getFirebaseAuth();
        if (auth) await signOut(auth);
        setIsAuthInitializing(false);
        return;
      }

      const verifiedRole: UserRole =
        claimRole === 'admin' ? 'admin' : claimRole === 'manager' ? 'manager' : 'employee';

      const profile: UserProfile = {
        id: empData.id || claimEmployeeId,
        companyId: claimCompanyId,
        authUid: fbUser.uid,
        name: empData.fullName || claimEmployeeId,
        employeeId: claimEmployeeId,
        designation:
          empData.designation ||
          (verifiedRole === 'admin'
            ? 'Company Administrator'
            : verifiedRole === 'manager'
            ? 'Reporting Manager'
            : 'Employee'),
        department: empData.department || 'General',
        status: empData.status || 'Active',
        email: empData.email || '',
        phone: empData.phone || '',
        manager: empData.manager || 'Executive Management',
        managerEmployeeId: empData.managerEmployeeId
          ? String(empData.managerEmployeeId).trim().toUpperCase()
          : null,
        joiningDate: empData.joiningDate || '',
        relievingDate: empData.relievingDate || null,
        avatarUrl:
          empData.avatarUrl ||
          `https://ui-avatars.com/api/?name=${encodeURIComponent(
            empData.fullName || claimEmployeeId
          )}&background=123B66&color=fff`,
        role: verifiedRole,
        shift: empData.shift || 'General Shift (09:00 AM - 05:30 PM)',
        workLocation: empData.assignedGeofence || 'Science & Industrial Resources HQ',
        geofenceEnabled: empData.geofenceEnabled !== false,
        fieldWorkAuthorized: Boolean(empData.fieldWorkAuthorized),
        assignedGeofence: empData.assignedGeofence,
        isManager: verifiedRole === 'manager',
        mustChangePassword: Boolean(empData.mustChangePassword || empData.forcePasswordChange),
      };

      setUser(profile);
      setRole(verifiedRole);
      setCompanyId(claimCompanyId);
      setMustChangePassword(Boolean(empData.mustChangePassword || empData.forcePasswordChange));
      setIsAuthenticated(true);

      // Load company-scoped branding (permitted for active members)
      try {
        const compSnap = await getDoc(doc(db, 'companies', claimCompanyId));
        if (compSnap.exists()) {
          const compData = compSnap.data() as Record<string, any>;
          const resolvedStatus = String(compData.status || 'Active');
          setCompanyStatus(resolvedStatus);
          const displayName = String(compData.companyName || compData.name || claimCompanyId);
          const logoPath =
            typeof compData.branding?.logoPath === 'string' &&
            compData.branding.logoPath.startsWith(`company-branding/${claimCompanyId}/`)
              ? compData.branding.logoPath
              : null;
          const logoUrl = logoPath ? await resolveCompanyLogoDownloadUrl(logoPath) : null;
          setCompanyBranding({
            companyId: claimCompanyId,
            displayName,
            logoPath,
            logoUrl,
            logoVersion: Number(compData.branding?.logoVersion || 0),
          });
          if (typeof document !== 'undefined') {
            document.title = `${displayName} | AtomSI`;
          }
        } else {
          setCompanyBranding({
            companyId: claimCompanyId,
            displayName: claimCompanyId,
            logoPath: null,
            logoUrl: null,
            logoVersion: 0,
          });
        }
      } catch {
        setCompanyBranding({
          companyId: claimCompanyId,
          displayName: claimCompanyId,
          logoPath: null,
          logoUrl: null,
          logoVersion: 0,
        });
      }
    } catch (err) {
      console.warn('Auth session validation failed:', err);
      const auth = getFirebaseAuth();
      if (auth) await signOut(auth).catch(() => {});
      setUser(null);
      setCompanyBranding(null);
      setIsAuthenticated(false);
    } finally {
      setIsAuthInitializing(false);
    }
  }, []);

  useEffect(() => {
    const auth = getFirebaseAuth();
    if (!auth) {
      setIsAuthInitializing(false);
      return;
    }
    const unsub = onIdTokenChanged(auth, (fbUser) => {
      void hydrateFromFirebaseUser(fbUser);
    });
    return () => unsub();
  }, [hydrateFromFirebaseUser]);

  const login = async ({
    companyCode,
    loginId,
    password,
    rememberMe = true,
  }: LoginParams): Promise<{ role: UserRole; mustChangePassword: boolean }> => {
    const auth = getFirebaseAuth();
    if (!auth) {
      throw new Error('Firebase authentication SDK is not initialized.');
    }

    await setPersistence(
      auth,
      rememberMe ? browserLocalPersistence : browserSessionPersistence
    );

    const { customToken, mustChangePassword: mustRotate } = await loginWithIdPasswordApi({
      companyCode,
      loginId,
      password,
    });

    const cred = await signInWithCustomToken(auth, customToken);
    const tokenResult = await cred.user.getIdTokenResult(true);
    const claimsRole = (tokenResult.claims.role as UserRole) || 'employee';

    await hydrateFromFirebaseUser(cred.user);
    return { role: claimsRole, mustChangePassword: mustRotate };
  };

  const logout = async (): Promise<void> => {
    const auth = getFirebaseAuth();
    try {
      sessionStorage.clear();
    } catch {}
    if (auth) {
      await signOut(auth);
    }
    setUser(null);
    setCompanyId(null);
    setCompanyBranding(null);
    setRole('employee');
    setMustChangePassword(false);
    setIsAuthenticated(false);
    if (typeof document !== 'undefined') {
      document.title = 'AtomSI | Attendance & Workforce Suite';
    }
  };

  const changeOwnPassword = async (currentPassword: string, newPassword: string): Promise<void> => {
    const auth = getFirebaseAuth();
    if (!auth) throw new Error('Firebase authentication not initialized.');

    const { customToken } = await changeOwnPasswordApi({ currentPassword, newPassword });
    const cred = await signInWithCustomToken(auth, customToken);
    setMustChangePassword(false);
    await hydrateFromFirebaseUser(cred.user);
  };

  const updateUserProfile = async (
    data: Partial<Pick<UserProfile, 'phone' | 'email' | 'avatarUrl'>>
  ): Promise<void> => {
    if (!user || !companyId) {
      throw new Error('Authentication session required before updating profile.');
    }

    const res = await updateOwnProfileApi({
      ...(data.phone !== undefined ? { phone: data.phone } : {}),
      ...(data.email !== undefined ? { email: data.email } : {}),
      ...(data.avatarUrl !== undefined ? { avatarUrl: data.avatarUrl } : {}),
    });

    const serverProfile = res.profile || {};
    setUser((prev) =>
      prev
        ? {
            ...prev,
            ...(serverProfile.phone !== undefined ? { phone: serverProfile.phone } : {}),
            ...(serverProfile.email !== undefined ? { email: serverProfile.email } : {}),
            ...(serverProfile.avatarUrl !== undefined ? { avatarUrl: serverProfile.avatarUrl } : {}),
          }
        : prev
    );
  };

  const restrictedBillingOnly =
    role === 'admin' && (companyStatus === 'Pending Payment' || companyStatus === 'Expired');

  return (
    <AuthContext.Provider
      value={{
        user,
        role,
        companyId,
        companyStatus,
        restrictedBillingOnly,
        companyBranding,
        isAuthenticated,
        isAuthInitializing,
        mustChangePassword,
        login,
        logout,
        changeOwnPassword,
        updateUserProfile,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
