import React, { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import { ModalPortal } from './ModalPortal';

export interface SlideOverDrawerProps {
  open: boolean;
  onClose: () => void;
  title?: string;
  header?: React.ReactNode;
  footer?: React.ReactNode;
  side?: 'left' | 'right';
  widthClass?: string;
  children: React.ReactNode;
}

export const SlideOverDrawer: React.FC<SlideOverDrawerProps> = ({
  open,
  onClose,
  title,
  header,
  footer,
  side = 'left',
  widthClass = 'w-[288px]',
  children,
}) => {
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const prevFocused = document.activeElement as HTMLElement | null;
    panelRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      prevFocused?.focus?.();
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <ModalPortal>
      <div
        className={`fixed inset-0 z-[60] bg-[#0F172A]/45 backdrop-blur-[2px] flex ${
        side === 'right' ? 'justify-end' : 'justify-start'
      }`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={title || 'Navigation drawer'}
        tabIndex={-1}
        className={`${widthClass} max-w-[92vw] bg-white h-full shadow-soft-xl flex flex-col outline-none`}
      >
        <div className="px-4 py-3 border-b border-[#E2E8F0] flex items-center justify-between gap-2 shrink-0">
          <div className="min-w-0 flex-1">
            {header || (title ? <h3 className="text-[15px] font-semibold text-[#0F172A] truncate">{title}</h3> : null)}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close drawer"
            className="min-w-[44px] min-h-[44px] -mr-1 inline-flex items-center justify-center rounded-[8px] text-[#475569] hover:bg-[#F1F5F9] hover:text-[#0F172A] transition-colors shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4">{children}</div>

        {footer && (
          <div className="p-4 border-t border-[#E2E8F0] bg-[#F6F8FB] shrink-0 pb-safe">{footer}</div>
        )}
      </div>
    </div>
    </ModalPortal>
  );
};
