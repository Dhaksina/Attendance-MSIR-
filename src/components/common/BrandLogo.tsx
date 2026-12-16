import React, { useEffect, useState } from 'react';

interface BrandLogoProps {
  logoUrl?: string | null;
  companyName?: string | null;
  variant?: 'light' | 'dark' | 'compact';
  className?: string;
}

/**
 * Renders the tenant-specific logo when available, falling back cleanly
 * to the AtomSI platform brand mark (never another tenant's logo).
 */
export const BrandLogo: React.FC<BrandLogoProps> = ({
  logoUrl,
  companyName,
  variant = 'light',
  className = '',
}) => {
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [logoUrl]);

  const trimmedName = (companyName || '').trim();
  const hasCustomLogo = Boolean(logoUrl && !imgFailed);

  if (hasCustomLogo) {
    return (
      <div className={`flex items-center gap-2.5 min-w-0 ${className}`}>
        <img
          src={logoUrl!}
          alt={trimmedName || 'Company Logo'}
          onError={() => setImgFailed(true)}
          className={
            variant === 'compact'
              ? 'h-8 w-auto max-w-[140px] object-contain rounded-md'
              : variant === 'dark'
              ? 'h-12 w-auto max-w-[200px] object-contain rounded-xl shadow-soft-sm bg-white/95 p-1.5 border border-white/20'
              : 'h-10 w-auto max-w-[190px] object-contain rounded-xl shadow-soft-xs border border-[#E4EAF1] bg-white p-1'
          }
        />
        {trimmedName && variant !== 'compact' && (
          <div className="min-w-0">
            <p
              className={`text-sm font-extrabold tracking-tight truncate ${
                variant === 'dark' ? 'text-white' : 'text-[#123B66]'
              }`}
              title={trimmedName}
            >
              {trimmedName}
            </p>
            <p
              className={`text-[10px] font-semibold uppercase tracking-wider ${
                variant === 'dark' ? 'text-white/70' : 'text-[#64748B]'
              }`}
            >
              Powered by AtomSI
            </p>
          </div>
        )}
      </div>
    );
  }

  // Default AtomSI platform branding
  const textColor = variant === 'dark' ? 'text-white' : 'text-[#123B66]';
  const subColor = variant === 'dark' ? 'text-white/75' : 'text-[#64748B]';

  return (
    <div className={`flex items-center gap-2.5 min-w-0 ${className}`}>
      <img
        src="/atomsi-icon.svg"
        alt="AtomSI"
        className={
          variant === 'compact'
            ? 'h-7 w-7 rounded-lg shrink-0'
            : variant === 'dark'
            ? 'h-11 w-11 rounded-xl shrink-0 shadow-soft-sm border border-white/20'
            : 'h-10 w-10 rounded-xl shrink-0 shadow-soft-xs'
        }
      />
      <div className="min-w-0">
        <p className={`font-extrabold tracking-tight leading-tight truncate ${variant === 'compact' ? 'text-sm' : 'text-lg'} ${textColor}`}>
          {trimmedName || 'AtomSI'}
        </p>
        {variant !== 'compact' && (
          <p className={`text-[10px] font-semibold uppercase tracking-wider truncate ${subColor}`}>
            {trimmedName ? 'Powered by AtomSI' : 'Workforce Suite'}
          </p>
        )}
      </div>
    </div>
  );
};
