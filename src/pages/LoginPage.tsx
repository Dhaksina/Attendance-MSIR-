import React, { useState, useMemo, useEffect } from 'react';
import {
  ShieldCheck,
  Lock,
  User,
  ArrowRight,
  Sparkles,
  Clock,
  Users,
  Eye,
  EyeOff,
  AlertCircle,
  CheckCircle2,
  Building2,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { isFirebaseConfigured } from '../lib/firebase';
import { fetchPublicCompanyBrandingApi } from '../services/authApi';
import { CompanyBrandingInfo, resolveCompanyLogoDownloadUrl } from '../utils/brandingValidation';
import { BrandLogo } from '../components/common/BrandLogo';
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
    <div className="min-h-screen w-full bg-[#F8FAFC] flex items-center justify-center p-4 sm:p-6 lg:p-8">
      <div className="w-full max-w-5xl bg-white rounded-3xl shadow-soft-xl border border-[#E4EAF1] overflow-hidden grid grid-cols-1 lg:grid-cols-12 min-h-[640px]">
        {/* Left Column */}
        <div className="lg:col-span-5 bg-gradient-to-br from-[#123B66] via-[#164577] to-[#2561A0] p-8 sm:p-10 flex flex-col justify-between text-white relative overflow-hidden">
          <div className="absolute top-0 right-0 -mr-16 -mt-16 w-64 h-64 bg-[#3D78C5]/30 rounded-full blur-3xl pointer-events-none" />
          <div className="absolute bottom-0 left-0 -ml-16 -mb-16 w-64 h-64 bg-[#F5C542]/15 rounded-full blur-2xl pointer-events-none" />

          <div className="relative z-10">
            <div className="flex items-center gap-3">
              <BrandLogo
                logoUrl={isSuperAdminRoute ? null : publicBranding?.logoUrl}
                companyName={isSuperAdminRoute ? 'AtomSI' : publicBranding?.displayName}
                variant="dark"
              />
            </div>

            <div className="mt-12 space-y-3">
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-white/10 backdrop-blur-sm border border-white/15 text-[#F5C542]">
                <Sparkles className="w-3.5 h-3.5" />
                Next-Gen Workforce Hub
              </span>
              <h2 className="text-2xl sm:text-3xl font-extrabold text-white leading-tight">
                Empowering teams with precision attendance & unified workflows.
              </h2>
              <p className="text-sm text-white/80 leading-relaxed pt-1">
                Verified ID authentication, geofenced check-ins, and company-isolated workforce analytics.
              </p>
            </div>
          </div>

          <div className="relative z-10 my-8 bg-white/10 backdrop-blur-md rounded-2xl p-4 border border-white/15 space-y-3">
            <div className="flex items-center justify-between text-xs">
              <div className="flex items-center gap-2">
                <Clock className="w-4 h-4 text-[#F5C542]" />
                <span className="font-semibold text-white">Verified Shift & GPS</span>
              </div>
              <span className="text-emerald-300 font-bold text-[11px]">Server Enforced</span>
            </div>
            <div className="flex items-center justify-between text-xs">
              <div className="flex items-center gap-2">
                <Users className="w-4 h-4 text-sky-300" />
                <span className="font-semibold text-white">Multi-Tenant Isolation</span>
              </div>
              <span className="text-white/80 font-mono text-[11px]">Firebase Auth</span>
            </div>
            <div className="flex items-center justify-between text-xs">
              <div className="flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-emerald-400" />
                <span className="font-semibold text-white">Zero Client Secrets</span>
              </div>
              <span className="text-white/80 text-[11px]">Custom Claims</span>
            </div>
          </div>

          <div className="relative z-10 text-xs text-white/60 flex items-center justify-between">
            <span>© 2026 AtomSI</span>
            <span>Secured Auth v5.0</span>
          </div>
        </div>

        {/* Right Column: ID + Password Login Form (No email required) */}
        <div className="lg:col-span-7 p-8 sm:p-12 lg:p-14 flex flex-col justify-center bg-white">
          <div className="max-w-md w-full mx-auto space-y-6">
            <div>
              <h3 className="text-2xl sm:text-3xl font-extrabold text-[#172033] tracking-tight">
                {isSuperAdminRoute ? 'Platform Super Admin Sign-In' : 'Sign In to Your Portal'}
              </h3>
              <p className="text-sm text-[#667085] mt-1.5 leading-relaxed">
                {isSuperAdminRoute ? (
                  <>
                    Enter your <strong>Super Admin ID</strong> and password to access the platform console.
                  </>
                ) : (
                  <>
                    Enter your <strong>Company Code</strong>, <strong>Employee ID</strong> (or{' '}
                    <code className="text-[#123B66] font-mono">admin</code> for Company Admin), and password.
                  </>
                )}
              </p>
            </div>

            <form onSubmit={handleSubmit} className="space-y-4 pt-1">
              {!isSuperAdminRoute && (
                <div>
                  <label className="text-xs font-bold text-[#172033] block mb-1.5">
                    Company Code
                  </label>
                  <div className="relative">
                    <Building2 className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-[#667085]" />
                    <input
                      type="text"
                      value={companyCode}
                      onChange={(e) => {
                        setCompanyCode(e.target.value.toUpperCase());
                        if (errorMessage) setErrorMessage(null);
                      }}
                      placeholder="e.g. REVA or MSIR"
                      required
                      autoComplete="organization"
                      className="w-full pl-10 pr-4 py-3 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-sm font-mono font-semibold text-[#172033] placeholder-[#94A3B8] focus:outline-none focus:border-[#3D78C5] focus:bg-white transition-all uppercase"
                    />
                  </div>
                </div>
              )}

              <div>
                <label className="text-xs font-bold text-[#172033] block mb-1.5">
                  {isSuperAdminRoute ? 'Super Admin ID' : 'Employee ID / Admin ID'}
                </label>
                <div className="relative">
                  <User className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-[#667085]" />
                  <input
                    type="text"
                    value={loginId}
                    onChange={(e) => {
                      setLoginId(e.target.value);
                      if (errorMessage) setErrorMessage(null);
                    }}
                    placeholder={isSuperAdminRoute ? 'Enter Super Admin ID (e.g. SA_ROOT)' : "Enter Employee ID or 'admin'"}
                    required
                    autoComplete="username"
                    className="w-full pl-10 pr-4 py-3 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-sm font-semibold text-[#172033] placeholder-[#94A3B8] focus:outline-none focus:border-[#3D78C5] focus:bg-white transition-all"
                  />
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="text-xs font-bold text-[#172033]">Password</label>
                  <button
                    type="button"
                    onClick={() =>
                      alert('Please contact your Company Administrator to issue a temporary password reset.')
                    }
                    className="text-xs font-semibold text-[#3D78C5] hover:underline"
                  >
                    Forgot password?
                  </button>
                </div>
                <div className="relative">
                  <Lock className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-[#667085]" />
                  <input
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      if (errorMessage) setErrorMessage(null);
                    }}
                    placeholder="Enter your password"
                    required
                    autoComplete="current-password"
                    className={`w-full pl-10 pr-10 py-3 bg-[#F8FAFC] border rounded-xl text-sm font-mono text-[#172033] placeholder-[#94A3B8] focus:outline-none focus:bg-white transition-all ${
                      errorMessage
                        ? 'border-red-400 focus:border-red-500 ring-1 ring-red-300'
                        : 'border-[#E4EAF1] focus:border-[#3D78C5]'
                    }`}
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute right-3.5 top-1/2 -translate-y-1/2 text-[#667085] hover:text-[#172033] transition-colors p-1"
                    title={showPassword ? 'Hide password' : 'Show password'}
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              {(!firebaseReady || errorMessage) && (
                <div className="p-3 bg-red-50 border border-red-200 rounded-xl flex items-start gap-2.5 text-xs text-red-700 animate-fade-in">
                  <AlertCircle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
                  <p className="font-semibold flex-1">
                    {!firebaseReady
                      ? 'Firebase environment configuration is missing. Contact your administrator to configure VITE_FIREBASE_* variables.'
                      : errorMessage}
                  </p>
                </div>
              )}

              <div className="flex items-center justify-between pt-1">
                <label className="flex items-center gap-2 cursor-pointer text-xs text-[#667085] font-medium">
                  <input
                    type="checkbox"
                    checked={rememberMe}
                    onChange={(e) => setRememberMe(e.target.checked)}
                    className="w-4 h-4 rounded text-[#3D78C5] focus:ring-[#3D78C5] border-[#E4EAF1]"
                  />
                  <span>Remember this browser</span>
                </label>
                <span className="text-[11px] text-emerald-700 font-medium flex items-center gap-1">
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                  Token Auth Enforced
                </span>
              </div>

              <button
                type="submit"
                disabled={isLoading || !firebaseReady}
                className="w-full py-3.5 px-6 rounded-xl font-bold text-sm text-white bg-[#123B66] hover:bg-[#1b4e84] shadow-soft-md transition-all flex items-center justify-center gap-2 disabled:opacity-75"
              >
                {isLoading ? (
                  <span>Verifying Credentials...</span>
                ) : (
                  <>
                    <span>Sign In Securely</span>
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
