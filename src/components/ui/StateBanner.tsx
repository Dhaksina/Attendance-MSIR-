import React from 'react';
import { AlertCircle, CheckCircle2, Info, RefreshCw, AlertTriangle } from 'lucide-react';

export interface StateBannerProps {
  variant: 'info' | 'success' | 'warning' | 'error';
  title?: string;
  message: string;
  onRetry?: () => void;
  retryLabel?: string;
  onDismiss?: () => void;
  action?: React.ReactNode;
  className?: string;
}

const BANNER_STYLES: Record<
  StateBannerProps['variant'],
  { wrap: string; Icon: React.ComponentType<{ className?: string }> }
> = {
  info: { wrap: 'bg-[#EFF6FF] border-[#BFDBFE] text-[#1D4ED8]', Icon: Info },
  success: { wrap: 'bg-[#ECFDF5] border-[#A7F3D0] text-[#047857]', Icon: CheckCircle2 },
  warning: { wrap: 'bg-[#FFFBEB] border-[#FDE68A] text-[#92400E]', Icon: AlertTriangle },
  error: { wrap: 'bg-[#FEF2F2] border-[#FECACA] text-[#B91C1C]', Icon: AlertCircle },
};

export const StateBanner: React.FC<StateBannerProps> = ({
  variant,
  title,
  message,
  onRetry,
  retryLabel = 'Retry',
  onDismiss,
  action,
  className = '',
}) => {
  const { wrap, Icon } = BANNER_STYLES[variant];
  return (
    <div
      role={variant === 'error' ? 'alert' : 'status'}
      className={`rounded-[12px] border px-4 py-3 flex flex-wrap items-center justify-between gap-3 ${wrap} ${className}`}
    >
      <div className="flex items-start gap-2.5 min-w-0">
        <Icon className="w-4 h-4 shrink-0 mt-0.5" />
        <div className="text-[13px] min-w-0">
          {title && <p className="font-semibold">{title}</p>}
          <p className={title ? 'mt-0.5 font-normal' : 'font-medium'}>{message}</p>
        </div>
      </div>
      {(onRetry || action || onDismiss) && (
        <div className="flex items-center gap-2 shrink-0">
          {action}
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="inline-flex items-center gap-1.5 min-h-[36px] px-3 py-1.5 rounded-[8px] bg-white/90 border border-current text-xs font-semibold hover:bg-white transition-colors shrink-0"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>{retryLabel}</span>
            </button>
          )}
          {onDismiss && (
            <button
              type="button"
              onClick={onDismiss}
              className="inline-flex items-center min-h-[36px] px-2.5 py-1.5 rounded-[8px] text-xs font-semibold hover:bg-white/60 transition-colors shrink-0"
            >
              Dismiss
            </button>
          )}
        </div>
      )}
    </div>
  );
};

export interface EmptyStateProps {
  icon?: React.ReactNode;
  title: string;
  description?: string;
  action?: React.ReactNode;
  className?: string;
}

export const EmptyState: React.FC<EmptyStateProps> = ({
  icon,
  title,
  description,
  action,
  className = '',
}) => {
  return (
    <div className={`py-12 px-6 text-center flex flex-col items-center justify-center gap-2 ${className}`}>
      {icon && (
        <div className="w-11 h-11 rounded-[12px] bg-[#F1F5F9] text-[#475569] flex items-center justify-center mb-1">
          {icon}
        </div>
      )}
      <h3 className="text-[15px] font-semibold text-[#0F172A]">{title}</h3>
      {description && <p className="text-[13px] text-[#475569] max-w-md">{description}</p>}
      {action && <div className="mt-3">{action}</div>}
    </div>
  );
};
