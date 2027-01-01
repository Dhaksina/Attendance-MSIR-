import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';

let openPortalCount = 0;
let previousBodyOverflow = '';

export interface ModalPortalProps {
  children: React.ReactNode;
  lockScroll?: boolean;
}

/**
 * Renders modal overlays directly into document.body so parent CSS animations,
 * transforms, or overflow rules never trap fixed overlays underneath MobileNav.
 * Uses a ref-counted body scroll lock so nested modals restore scroll cleanly.
 */
export const ModalPortal: React.FC<ModalPortalProps> = ({
  children,
  lockScroll = true,
}) => {
  useEffect(() => {
    if (!lockScroll || typeof document === 'undefined') return;
    if (openPortalCount === 0) {
      previousBodyOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
    }
    openPortalCount += 1;
    return () => {
      openPortalCount = Math.max(0, openPortalCount - 1);
      if (openPortalCount === 0) {
        document.body.style.overflow = previousBodyOverflow;
      }
    };
  }, [lockScroll]);

  if (typeof document === 'undefined') {
    return <>{children}</>;
  }

  return createPortal(children, document.body);
};
