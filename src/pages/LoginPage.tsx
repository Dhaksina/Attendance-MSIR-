import React, { useState, useMemo, useEffect } from 'react';
import {
  ShieldCheck,
  Lock,
  User,
  ArrowRight,
  Clock,
  Users,
  Eye,
  EyeOff,
  Building2,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { isFirebaseConfigured } from '../lib/firebase';
import { fetchPublicCompanyBrandingApi } from '../services/authApi';
import { CompanyBrandingInfo, resolveCompanyLogoDownloadUrl } from '../utils/brandingValidation';
import { BrandLogo } from '../components/common/BrandLogo';
import { StateBanner } from '../components/ui';
import { UserRole } from '../types';

interface LoginPageProps {
  onSuccess: (targetRole?: UserRole) => void;
}

const resolveInitialCompanyCode = (): string => {
  if (typeof window === 'undefined') return '';
  try {
    const urlParams = new URLSearchParams(window.location.search);
    const qp = urlParams.get('c') || urlParams.get('company');
    if (qp && /^[a-zA-Z0-9_-]{2,24}$/.test(qp.trim())) {
      return qp.trim().toUpperCase();
    }
    const host = window.location.hostname.toLowerCase();
    if (host.endsWith('.atenhr.com')) {
      const sub = host.split('.')[0];
      if (sub && sub !== 'app' && sub !== 'www') {
        return sub.toUpperCase();
      }
    }
    const savedCode = localStorage.getItem('aten_last_company_code');
    if (savedCode && /^[a-zA-Z0-9_-]{2,24}$/.test(savedCode.trim())) {
      return savedCode.trim().toUpperCase();
    }
  } catch {}
  return '';
};

export const LoginPage: React.FC<LoginPageProps> = ({ onSuccess }) => {
  const { login } = useAuth();
  const firebaseReady = isFirebaseConfigured();
  const isSuperAdminRoute =
    typeof window !== 'undefined' && /^\/superadmin(\/login)?\/?$/i.test(window.location.pathname);
  const initialCompany = useMemo(() => (isSuperAdminRoute ? 'PLATFORM' : resolveInitialCompanyCode()), [isSuperAdminRoute]);
  const [companyCode, setCompanyCode] = useState(initialCompany);
  const [loginId, setLoginId] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [rememberMe, setRememberMe] = useState(true);
  const [isLoading, setIsLoading] = useState(false);
  const [publicBranding, setPublicBranding] = useState<CompanyBrandingInfo | null>(null);

  useEffect(() => {
    if (isSuperAdminRoute) {
      setPublicBranding(null);
      return;
    }

    const cleaned = companyCode.trim().toUpperCase();
    if (!/^[A-Z0-9_-]{2,24}$/.test(cleaned) || cleaned === 'PLATFORM' || cleaned === 'SUPERADMIN') {
      setPublicBranding(null);
      return;
    }

    const controller = new AbortController();
    const delayMs = cleaned === initialCompany ? 0 : 250;
    const timer = window.setTimeout(async () => {
      try {
        const res = await fetchPublicCompanyBrandingApi(cleaned, controller.signal);
        if (controller.signal.aborted) return;
        if (!res.found || !res.branding) {
          setPublicBranding(null);
          return;
        }
        const logoUrl = res.branding.logoPath
          ? await resolveCompanyLogoDownloadUrl(res.branding.logoPath)
          : null;
        if (controller.signal.aborted) return;
        setPublicBranding({
          companyId: res.branding.companyId,
          displayName: res.branding.displayName,
          logoPath: res.branding.logoPath,
          logoUrl,
          logoVersion: res.branding.logoVersion,
        });
      } catch {
        if (!controller.signal.aborted) {
          setPublicBranding(null);
        }
      }
    }, delayMs);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [companyCode, initialCompany, isSuperAdminRoute]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);

    const cleanedCompany = isSuperAdminRoute ? 'PLATFORM' : companyCode.trim().toUpperCase();
    const cleanedId = loginId.trim();
    if (!cleanedCompany || !cleanedId || !password) {
      setErrorMessage(
        isSuperAdminRoute
          ? 'Super Admin ID and Password are required.'
          : 'Company Code, User ID, and Password are required.'
      );
      return;
    }

    setIsLoading(true);
    try {
      const result = await login({
        companyCode: cleanedCompany,
        loginId: cleanedId,
        password,
        rememberMe,
      });
      if (!isSuperAdminRoute) {
        try {
          localStorage.setItem('aten_last_company_code', cleanedCompany);
        } catch {}
      }
      onSuccess(result.role);
    } catch (err: any) {
      setErrorMessage(err?.message || 'Invalid credentials or inactive account.');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="min-h-screen w-full bg-[#F6F8FB] flex items-center justify-center p-4 sm:p-6 lg:p-8">
      <div className="w-full max-w-5xl bg-white rounded-[16px] shadow-soft-lg border border-[#E2E8F0] overflow-hidden grid grid-cols-1 lg:grid-cols-12">
        {/* Left Column: AtomSI / Tenant Brand Identity */}
        <div className="lg:col-span-5 bg-[#0F2D52] p-6 sm:p-8 lg:p-10 flex flex-col justify-between text-white">
          <div>
            <div className="flex items-center justify-between gap-3">
              <BrandLogo
                logoUrl={isSuperAdminRoute ? null : publicBranding?.logoUrl}
                companyName={isSuperAdminRoute ? 'AtomSI' : publicBranding?.displayName}
                variant="dark"
              />
              {isSuperAdminRoute && (
                <span className="px-2.5 py-1 rounded-full text-[11px] font-semibold bg-white/10 border border-white/20 text-[#F5C542] whitespace-nowrap">
                  Platform Admin
                </span>
              )}
            </div>

            <div className="mt-6 lg:mt-10 space-y-2.5">
              <p className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[#93C5FD]">
                {isSuperAdminRoute ? 'AtomSI Platform Administration' : 'Enterprise Workforce Suite'}
              </p>
              <h1 className="text-xl sm:text-2xl lg:text-[26px] font-bold text-white leading-snug tracking-[-0.02em]">
                {isSuperAdminRoute
                  ? 'Centralized tenant governance, subscriptions, and billing.'
                  : 'Precision attendance, leave, and claims in one secure workspace.'}
              </h1>
              <p className="hidden sm:block text-[13px] text-white/80 leading-relaxed">
                {isSuperAdminRoute
                  ? 'Manage company onboarding, branding, storage allocations, and commercial agreements across all AtomSI tenants.'
                  : 'Role-tailored portals for employees, managers, and HR administrators with verified attendance and transparent approvals.'}
              </p>
            </div>
          </div>

          <div className="hidden lg:block my-8 bg-white/[0.07] rounded-[12px] p-4 border border-white/15 space-y-3">
            <div className="flex items-center gap-3 text-[13px]">
              <div className="w-8 h-8 rounded-[8px] bg-white/10 flex items-center justify-center shrink-0">
                <ShieldCheck className="w-4 h-4 text-[#F5C542]" />
              </div>
              <div>
                <p className="font-semibold text-white leading-tight">Secure Role-Based Access</p>
                <p className="text-xs text-white/70">Dedicated permissions for every role</p>
              </div>
            </div>
            <div className="flex items-center gap-3 text-[13px]">
              <div className="w-8 h-8 rounded-[8px] bg-white/10 flex items-center justify-center shrink-0">
                <Users className="w-4 h-4 text-[#93C5FD]" />
              </div>
              <div>
                <p className="font-semibold text-white leading-tight">Isolated Company Workspaces</p>
                <p className="text-xs text-white/70">Independent tenant data and branding</p>
              </div>
            </div>
            <div className="flex items-center gap-3 text-[13px]">
              <div className="w-8 h-8 rounded-[8px] bg-white/10 flex items-center justify-center shrink-0">
                <Clock className="w-4 h-4 text-[#6EE7B7]" />
              </div>
              <div>
                <p className="font-semibold text-white leading-tight">Verified Attendance &amp; Workflows</p>
                <p className="text-xs text-white/70">Policy-enforced shifts, leave, and reports</p>
              </div>
            </div>
          </div>

          <div className="hidden lg:flex text-xs text-white/65 items-center justify-between pt-4 border-t border-white/10">
            <span>© 2026 AtomSI</span>
            <span>Enterprise Workforce Suite</span>
          </div>
        </div>

        {/* Right Column: ID + Password Login Form */}
        <div className="lg:col-span-7 p-6 sm:p-10 lg:p-12 flex flex-col justify-center bg-white">
          <div className="max-w-md w-full mx-auto space-y-6">
            <div>
              <h2 className="text-[22px] sm:text-2xl font-bold text-[#0F172A] tracking-[-0.02em]">
                {isSuperAdminRoute ? 'Platform Super Admin Sign-In' : 'Sign In to Your Portal'}
              </h2>
              <p className="text-[13px] text-[#475569] mt-1.5 leading-relaxed">
                {isSuperAdminRoute ? (
                  <>
                    Enter your <strong>Super Admin ID</strong> and password to access the platform console.
                  </>
                ) : (
                  <>
                    Enter your <strong>Company Code</strong>, <strong>Employee ID</strong> (or{' '}
                    <code className="text-[#0F2D52] font-semibold bg-[#F1F5F9] px-1.5 py-0.5 rounded">admin</code>{' '}
                    for Company Admin), and password.
                  </>
                )}
              </p>
            </div>

            <form onSubmit={handleSubmit} className="space-y-4">
              {!isSuperAdminRoute && (
                <div>
                  <label htmlFor="login-company-code" className="text-xs font-semibold text-[#0F172A] block mb-1.5">
                    Company Code
                  </label>
                  <div className="relative">
                    <Building2 className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-[#5B6B7F]" />
                    <input
                      id="login-company-code"
                      type="text"
                      value={companyCode}
                      onChange={(e) => {
                        setCompanyCode(e.target.value.toUpperCase());
                        if (errorMessage) setErrorMessage(null);
                      }}
                      placeholder="e.g. REVA or MSIR"
                      required
                      autoComplete="organization"
                      className="w-full min-h-[44px] pl-10 pr-4 py-2.5 bg-[#F6F8FB] border border-[#CBD5E1] rounded-[8px] text-sm font-semibold text-[#0F172A] placeholder-[#5B6B7F]/70 focus:outline-none focus:border-[#2563EB] focus:bg-white transition-colors uppercase"
                    />
                  </div>
                </div>
              )}

              <div>
                <label htmlFor="login-user-id" className="text-xs font-semibold text-[#0F172A] block mb-1.5">
                  {isSuperAdminRoute ? 'Super Admin ID' : 'Employee ID / Admin ID'}
                </label>
                <div className="relative">
                  <User className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-[#5B6B7F]" />
                  <input
                    id="login-user-id"
                    type="text"
                    value={loginId}
                    onChange={(e) => {
                      setLoginId(e.target.value);
                      if (errorMessage) setErrorMessage(null);
                    }}
                    placeholder={isSuperAdminRoute ? 'Enter Super Admin ID' : "Enter Employee ID or 'admin'"}
                    required
                    autoComplete="username"
                    className="w-full min-h-[44px] pl-10 pr-4 py-2.5 bg-[#F6F8FB] border border-[#CBD5E1] rounded-[8px] text-sm font-medium text-[#0F172A] placeholder-[#5B6B7F]/70 focus:outline-none focus:border-[#2563EB] focus:bg-white transition-colors"
                  />
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label htmlFor="login-password" className="text-xs font-semibold text-[#0F172A]">
                    Password
                  </label>
                  <button
                    type="button"
                    onClick={() =>
                      alert(
                        isSuperAdminRoute
                          ? 'Contact your platform security administrator for Super Admin credential recovery.'
                          : 'Please contact your Company Administrator to issue a temporary password reset.'
                      )
                    }
                    className="text-xs font-semibold text-[#1D4ED8] hover:underline py-1"
                  >
                    Forgot password?
                  </button>
                </div>
                <div className="relative">
                  <Lock className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-[#5B6B7F]" />
                  <input
                    id="login-password"
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      if (errorMessage) setErrorMessage(null);
                    }}
                    placeholder="Enter your password"
                    required
                    autoComplete="current-password"
                    className={`w-full min-h-[44px] pl-10 pr-12 py-2.5 bg-[#F6F8FB] border rounded-[8px] text-sm text-[#0F172A] placeholder-[#5B6B7F]/70 focus:outline-none focus:bg-white transition-colors ${
                      errorMessage
                        ? 'border-[#B91C1C] focus:border-[#B91C1C]'
                        : 'border-[#CBD5E1] focus:border-[#2563EB]'
                    }`}
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="absolute right-1 top-1/2 -translate-y-1/2 min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-[8px] text-[#475569] hover:text-[#0F172A] transition-colors"
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              {(!firebaseReady || errorMessage) && (
                <StateBanner
                  variant="error"
                  message={
                    !firebaseReady
                      ? 'Application authentication service is not configured. Please contact your system administrator.'
                      : errorMessage || ''
                  }
                />
              )}

              <div className="flex items-center justify-between pt-0.5">
                <label className="min-h-[44px] flex items-center gap-2 cursor-pointer text-xs text-[#475569] font-medium">
                  <input
                    type="checkbox"
                    checked={rememberMe}
                    onChange={(e) => setRememberMe(e.target.checked)}
                    className="w-4 h-4 rounded border-[#CBD5E1] text-[#0F2D52] focus:ring-[#2563EB]"
                  />
                  <span>Keep me signed in on this browser</span>
                </label>
              </div>

              <button
                type="submit"
                disabled={isLoading || !firebaseReady}
                className="w-full min-h-[44px] py-3 px-6 rounded-[8px] font-semibold text-sm text-white bg-[#0F2D52] hover:bg-[#163F73] transition-colors flex items-center justify-center gap-2 disabled:opacity-65"
              >
                {isLoading ? (
                  <span>Verifying Credentials...</span>
                ) : (
                  <>
                    <span>Sign In</span>
                    <ArrowRight className="w-4 h-4" />
                  </>
                )}
              </button>
            </form>
          </div>
        </div>
      </div>
    </div>
  );
};
