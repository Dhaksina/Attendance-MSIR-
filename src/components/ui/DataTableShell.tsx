import React from 'react';
import { EmptyState, StateBanner } from './StateBanner';

export interface DataTableShellProps {
  title?: string;
  subtitle?: string;
  toolbar?: React.ReactNode;
  isLoading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  isEmpty?: boolean;
  emptyTitle?: string;
  emptyDescription?: string;
  emptyAction?: React.ReactNode;
  footer?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}

export const DataTableShell: React.FC<DataTableShellProps> = ({
  title,
  subtitle,
  toolbar,
  isLoading = false,
  error = null,
  onRetry,
  isEmpty = false,
  emptyTitle = 'No records found',
  emptyDescription,
  emptyAction,
  footer,
  children,
  className = '',
}) => {
  return (
    <section className={`bg-white rounded-[12px] border border-[#E2E8F0] overflow-hidden ${className}`}>
      {(title || toolbar) && (
        <div className="px-5 py-4 border-b border-[#E2E8F0] flex flex-wrap items-center justify-between gap-3">
          {title && (
            <div className="min-w-0">
              <h3 className="text-[15px] font-semibold text-[#0F172A]">{title}</h3>
              {subtitle && <p className="text-xs text-[#5B6B7F] mt-0.5">{subtitle}</p>}
            </div>
          )}
          {toolbar && <div className="flex items-center gap-2 flex-wrap">{toolbar}</div>}
        </div>
      )}

      {error ? (
        <div className="p-5">
          <StateBanner variant="error" message={error} onRetry={onRetry} />
        </div>
      ) : isLoading ? (
        <div className="p-5 space-y-3" aria-busy="true" aria-label="Loading table data">
          {[0, 1, 2, 3].map((row) => (
            <div key={row} className="h-10 rounded-[8px] bg-[#F1F5F9] animate-pulse" />
          ))}
        </div>
      ) : isEmpty ? (
        <EmptyState title={emptyTitle} description={emptyDescription} action={emptyAction} />
      ) : (
        <div className="overflow-x-auto">{children}</div>
      )}

      {footer && <div className="px-5 py-3 border-t border-[#E2E8F0] bg-[#F6F8FB]">{footer}</div>}
    </section>
  );
};
