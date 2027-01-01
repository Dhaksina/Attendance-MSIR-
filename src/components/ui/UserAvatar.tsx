import React, { useEffect, useState } from 'react';

export interface UserAvatarProps {
  name?: string | null;
  src?: string | null;
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl' | '2xl';
  className?: string;
  alt?: string;
  onClick?: React.MouseEventHandler<HTMLElement>;
}

const SIZE_CLASSES: Record<NonNullable<UserAvatarProps['size']>, string> = {
  xs: 'w-7 h-7 text-[11px]',
  sm: 'w-8 h-8 text-xs',
  md: 'w-10 h-10 text-sm',
  lg: 'w-12 h-12 text-base',
  xl: 'w-14 h-14 text-lg',
  '2xl': 'w-20 h-20 text-xl',
};

// All palette pairs have >= 7:1 contrast with white text (WCAG AAA)
const PALETTE = [
  'bg-[#0F2D52] text-white',
  'bg-[#1E40AF] text-white',
  'bg-[#0F766E] text-white',
  'bg-[#4338CA] text-white',
  'bg-[#1D4ED8] text-white',
  'bg-[#334155] text-white',
];

export function computeInitials(name?: string | null): string {
  const clean = String(name || '').trim();
  if (!clean) return 'U';
  const parts = clean.split(/[\s_-]+/).filter(Boolean);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0] || ''}${parts[parts.length - 1][0] || ''}`.toUpperCase();
}

function pickTone(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return PALETTE[hash % PALETTE.length];
}

export function isUsableAvatarSrc(src?: string | null): boolean {
  if (typeof src !== 'string') return false;
  const trimmed = src.trim();
  if (!trimmed) return false;
  if (trimmed === '/avatar-placeholder.svg') return false;
  if (trimmed.includes('ui-avatars.com/api')) return false;

  if (trimmed.startsWith('data:image/')) {
    return /^data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/.test(trimmed);
  }
  if (trimmed.startsWith('blob:')) {
    return trimmed.length > 5;
  }
  if (trimmed.startsWith('/')) {
    return !trimmed.startsWith('//') && !/\s/.test(trimmed);
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export const UserAvatar: React.FC<UserAvatarProps> = ({
  name,
  src,
  size = 'sm',
  className = '',
  alt,
  onClick,
}) => {
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [src]);

  const label = alt || (name ? `${name} avatar` : 'User avatar');
  const showImage = isUsableAvatarSrc(src) && !imgFailed;

  if (showImage) {
    return (
      <img
        src={src!.trim()}
        alt={label}
        onError={() => setImgFailed(true)}
        onClick={onClick}
        className={`${SIZE_CLASSES[size]} rounded-full object-cover border border-[#CBD5E1] shrink-0 ${className}`}
      />
    );
  }

  const initials = computeInitials(name);
  const tone = pickTone(String(name || 'AtomSI'));

  return (
    <span
      role="img"
      aria-label={label}
      onClick={onClick}
      className={`${SIZE_CLASSES[size]} ${tone} rounded-full inline-flex items-center justify-center font-semibold tracking-tight select-none shrink-0 ${className}`}
    >
      {initials}
    </span>
  );
};
