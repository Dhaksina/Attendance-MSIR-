import React from 'react';
import { StatusTone } from './StatusBadge';

export interface StatCardProps {
  label: string;
  value: string | number;
  meta?: string;
  icon?: React.ReactNode;
  tone?: StatusTone;
  className?: string;
}

const ICON_TONE: Record<StatusTone, string> = {
  success: 'bg-[#ECFDF5] text-[#047857]',
  warning: 'bg-[#FFFBEB] text-[#92400E]',
  danger: 'bg-[#FEF2F2] text-[#B91C1C]',
  info: 'bg-[#EFF6FF] text-[#1D4ED8]',
  neutral: 'bg-[#F1F5F9] text-[#334155]',
};

export const StatCard: React.FC<StatCardProps> = ({
  label,
  value,
  meta,
  icon,
  tone = 'neutral',
  className = '',
}) => {
  return (
    <div
      className={`bg-white rounded-[12px] border border-[#E2E8F0] p-5 flex flex-col justify-between gap-2 ${className}`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-[0.04em] text-[#5B6B7F]">
          {label}
        </span>
        {icon && (
          <div className={`w-8 h-8 rounded-[8px] flex items-center justify-center shrink-0 ${ICON_TONE[tone]}`}>
            {icon}
          </div>
        )}
      </div>
      <div className="text-[26px] font-bold text-[#0F172A] tabular-nums leading-tight">
        {value}
      </div>
      {meta && <p className="text-xs font-medium text-[#475569] leading-snug">{meta}</p>}
    </div>
  );
};
