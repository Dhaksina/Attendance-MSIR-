import React from 'react';
import { Lock, X } from 'lucide-react';
import { ModalPortal } from '../ui';

interface DatabaseConfigModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConfigSaved?: () => void;
}

/**
 * Legacy runtime database switcher retired in Phase 1 Security Remediation.
 * Database endpoint configuration is enforced strictly via server/build environment variables.
 */
export const DatabaseConfigModal: React.FC<DatabaseConfigModalProps> = ({ isOpen, onClose }) => {
  if (!isOpen) return null;

  return (
    <ModalPortal>
    <div className="fixed inset-0 z-[60] bg-black/50 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="bg-white rounded-3xl p-6 max-w-md w-full border border-[#E4EAF1] shadow-soft-2xl space-y-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <Lock className="w-5 h-5 text-[#123B66]" />
            <h3 className="text-base font-extrabold text-[#172033]">Database Configuration Locked</h3>
          </div>
          <button onClick={onClose} className="p-1.5 rounded-full hover:bg-[#F8FAFC]">
            <X className="w-4 h-4 text-[#667085]" />
          </button>
        </div>
        <p className="text-xs text-[#667085] leading-relaxed">
          Client-side database overrides have been disabled for security. This application is bound to tenant-isolated Firebase Firestore via server configuration.
        </p>
        <div className="flex justify-end">
          <button
            onClick={onClose}
            className="px-4 py-2 rounded-xl text-xs font-bold text-white bg-[#123B66]"
          >
            Close
          </button>
        </div>
      </div>
    </div>
    </ModalPortal>
  );
};
