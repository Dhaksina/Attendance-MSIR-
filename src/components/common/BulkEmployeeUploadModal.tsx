import React, { useCallback, useEffect, useState, useRef } from 'react';
import { ModalPortal, UserAvatar } from '../ui';
import {
  Upload,
  Download,
  FileSpreadsheet,
  CheckCircle2,
  AlertCircle,
  X,
  Users,
  Briefcase,
  UserCheck,
  Shield,
  FileText,
} from 'lucide-react';
import { EmployeeDirectoryItem } from '../../types';

interface ImportRowError {
  employeeId: string;
  reason: string;
}

interface ImportBatchResult {
  created?: Array<{ employeeId: string; fullName: string; tempPassword?: string }>;
  errors?: ImportRowError[];
}

interface BulkEmployeeUploadModalProps {
  isOpen: boolean;
  onClose: () => void;
  existingManagers?: Array<{ employeeId: string; fullName: string; designation?: string }>;
  onImportComplete: (importedEmployees: EmployeeDirectoryItem[]) => Promise<ImportBatchResult | void> | void;
}

const SAMPLE_CSV = `FullName,EmployeeId,Designation,Department,Email,Phone,Role,ManagerEmployeeId,Shift
Karthik Raman,EMP41001,Senior Mass Calibration Engineer,Mechanical & Mass Calibration,karthik.r@msircalibration.com,+91 98765 00001,Employee,M1001,General Shift
Dr. S. Narayanan,M1001,Technical Director (Calibration),Mechanical & Mass Calibration,narayanan.s@msircalibration.com,+91 98765 00002,Manager,,General Shift
`;

export const BulkEmployeeUploadModal: React.FC<BulkEmployeeUploadModalProps> = ({
  isOpen,
  onClose,
  existingManagers = [],
  onImportComplete,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [parsedEmployees, setParsedEmployees] = useState<EmployeeDirectoryItem[]>([]);
  const [parseErrors, setParseErrors] = useState<ImportRowError[]>([]);
  const [importSummary, setImportSummary] = useState<{
    createdCount: number;
    errors: ImportRowError[];
  } | null>(null);
  const [csvText, setCsvText] = useState('');
  const [mode, setMode] = useState<'upload' | 'paste'>('upload');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);

  const resetAndClose = useCallback(() => {
    setParsedEmployees([]);
    setParseErrors([]);
    setImportSummary(null);
    setErrorMsg(null);
    setCsvText('');
    onClose();
  }, [onClose]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isProcessing) {
        resetAndClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, isProcessing, resetAndClose]);

  if (!isOpen) return null;

  const downloadSampleTemplate = () => {
    const blob = new Blob([SAMPLE_CSV], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', 'employees_and_managers_template.csv');
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const parseCsvContent = (content: string) => {
    setErrorMsg(null);
    setImportSummary(null);
    setParseErrors([]);
    const lines = content.trim().split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length < 2) {
      setErrorMsg('CSV file is empty or missing headers.');
      return;
    }

    const header = lines[0].split(',').map((h) => h.trim().toLowerCase().replace(/[^a-z0-9]/g, ''));
    const rows = lines.slice(1);

    const getColIndex = (names: string[]): number => {
      for (const name of names) {
        const idx = header.indexOf(name);
        if (idx !== -1) return idx;
      }
      return -1;
    };

    const nameIdx = getColIndex(['fullname', 'name', 'employeename']);
    const idIdx = getColIndex(['employeeid', 'empid', 'id']);
    const desigIdx = getColIndex(['designation', 'roletitle', 'title', 'position']);
    const deptIdx = getColIndex(['department', 'dept', 'unit']);
    const emailIdx = getColIndex(['email', 'mail', 'workemail']);
    const phoneIdx = getColIndex(['phone', 'mobile', 'contact']);
    const roleIdx = getColIndex(['role', 'ismanager', 'type']);
    const mgrIdx = getColIndex(['manageremployeeid', 'manager', 'reportingmanager', 'managername']);
    const shiftIdx = getColIndex(['shift', 'shiftname']);

    const employees: EmployeeDirectoryItem[] = [];
    const skippedRows: ImportRowError[] = [];
    const seenIds = new Set<string>();
    const todayIst = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

    // Pre-pass: collect managers declared inside the CSV itself so preview resolution works by ID or fullName
    const batchManagers: Array<{ employeeId: string; fullName: string }> = [...existingManagers];
    rows.forEach((line) => {
      const values = line.split(/,(?=(?:(?:[^"]*"){2})*[^"]*$)/).map((v) => v.trim().replace(/^"|"$/g, ''));
      const fullName = (nameIdx !== -1 ? values[nameIdx] : values[0] || '').trim();
      const employeeId = (idIdx !== -1 ? values[idIdx] : values[1] || '').trim().toUpperCase();
      const roleStr = roleIdx !== -1 ? values[roleIdx].toLowerCase() : '';
      const isManager = roleStr === 'manager' || roleStr === 'true' || roleStr === 'yes';
      if (fullName && employeeId && isManager) {
        batchManagers.push({ employeeId, fullName });
      }
    });

    rows.forEach((line, idx) => {
      const rowNum = idx + 2;
      const values = line.split(/,(?=(?:(?:[^"]*"){2})*[^"]*$)/).map((v) => v.trim().replace(/^"|"$/g, ''));
      if (values.length < 2) {
        skippedRows.push({ employeeId: `Row ${rowNum}`, reason: 'Too few CSV columns.' });
        return;
      }

      const fullName = (nameIdx !== -1 ? values[nameIdx] : values[0] || '').trim();
      const rawId = (idIdx !== -1 ? values[idIdx] : values[1] || '').trim();
      const employeeId = rawId.toUpperCase();
      if (!fullName || !employeeId || employeeId === 'ADMIN') {
        skippedRows.push({
          employeeId: employeeId || `Row ${rowNum}`,
          reason: 'Missing Full Name or invalid Employee ID (ADMIN reserved).',
        });
        return;
      }
      if (seenIds.has(employeeId)) {
        skippedRows.push({ employeeId, reason: `Duplicate Employee ID in CSV at row ${rowNum}.` });
        return;
      }
      seenIds.add(employeeId);

      const designation = desigIdx !== -1 ? values[desigIdx] : 'Staff Specialist';
      const department = deptIdx !== -1 ? values[deptIdx] : 'General';
      const email = emailIdx !== -1 ? values[emailIdx] : '';
      const phone = phoneIdx !== -1 ? values[phoneIdx] : '';
      const roleStr = roleIdx !== -1 ? values[roleIdx].toLowerCase() : '';
      const isManager = roleStr === 'manager' || roleStr === 'true' || roleStr === 'yes';
      const rawManagerRef = mgrIdx !== -1 ? values[mgrIdx].trim() : '';

      // Best-effort client preview resolution by ID or Name (authoritative resolution runs server-side)
      let previewMgrId: string | null = rawManagerRef || null;
      let previewMgrLabel = rawManagerRef || 'Executive Management';
      if (rawManagerRef) {
        const byId = batchManagers.find((m) => m.employeeId.toUpperCase() === rawManagerRef.toUpperCase());
        const normalizedTarget = rawManagerRef.replace(/\s*\([^)]*\)\s*$/, '').trim().replace(/\s+/g, ' ').toLowerCase();
        const byName = batchManagers.filter(
          (m) => m.fullName.trim().replace(/\s+/g, ' ').toLowerCase() === normalizedTarget
        );
        if (byId) {
          previewMgrId = byId.employeeId;
          previewMgrLabel = `${byId.fullName} (${byId.employeeId})`;
        } else if (byName.length === 1) {
          previewMgrId = byName[0].employeeId;
          previewMgrLabel = `${byName[0].fullName} (${byName[0].employeeId})`;
        }
      }

      const shift = shiftIdx !== -1 ? values[shiftIdx] : 'General Shift (09:00 AM - 05:30 PM)';

      employees.push({
        id: employeeId,
        employeeId,
        fullName,
        designation,
        department,
        email,
        phone,
        manager: previewMgrLabel,
        managerEmployeeId: previewMgrId,
        isManager,
        role: isManager ? 'manager' : 'employee',
        status: 'Active',
        shift,
        todayStatus: 'Absent',
        joiningDate: todayIst,
        geofenceEnabled: true,
        assignedGeofence: 'Office Geofence',
        avatarUrl: `https://ui-avatars.com/api/?name=${encodeURIComponent(fullName)}&background=${isManager ? '123B66' : '3D78C5'}&color=fff`,
      });
    });

    setParseErrors(skippedRows);
    if (employees.length === 0) {
      setParsedEmployees([]);
      setErrorMsg('No valid unique employee records found in CSV (EmployeeId & FullName required).');
      return;
    }

    setParsedEmployees(employees);
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.csv')) {
      setErrorMsg('Please upload a UTF-8 .csv file.');
      return;
    }

    const reader = new FileReader();
    reader.onload = (event) => {
      const text = event.target?.result as string;
      if (text) parseCsvContent(text);
    };
    reader.readAsText(file);
  };

  const handleImport = async () => {
    if (parsedEmployees.length === 0) return;
    setErrorMsg(null);
    setImportSummary(null);
    setIsProcessing(true);

    try {
      const result = await onImportComplete(parsedEmployees);
      const serverErrors = result && Array.isArray(result.errors) ? result.errors : [];
      const createdCount = result && Array.isArray(result.created) ? result.created.length : parsedEmployees.length;
      const combinedErrors = [...parseErrors, ...serverErrors];

      if (combinedErrors.length > 0) {
        setImportSummary({ createdCount, errors: combinedErrors });
        return;
      }

      resetAndClose();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to import employees.');
    } finally {
      setIsProcessing(false);
    }
  };

  return (
    <ModalPortal>
    <div
      className="fixed inset-0 z-[60] bg-black/50 backdrop-blur-sm flex items-center justify-center p-4 animate-fade-in overflow-y-auto"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isProcessing) resetAndClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Upload Employee & Manager Data"
        className="bg-white rounded-3xl p-6 sm:p-8 max-w-3xl w-full border border-[#E4EAF1] shadow-soft-2xl relative my-8 max-h-[90vh] overflow-y-auto"
      >
        <button
          type="button"
          onClick={resetAndClose}
          aria-label="Close bulk upload"
          className="absolute top-6 right-6 p-2 rounded-full bg-[#F8FAFC] text-[#667085] hover:bg-[#EAF2FB] transition-colors"
        >
          <X className="w-5 h-5" />
        </button>

        <div className="flex items-center gap-3">
          <div className="w-12 h-12 rounded-2xl bg-[#3D78C5]/10 text-[#3D78C5] flex items-center justify-center">
            <Upload className="w-6 h-6" />
          </div>
          <div>
            <h3 className="text-xl sm:text-2xl font-extrabold text-[#172033]">
              Upload Employee & Manager Data
            </h3>
            <p className="text-xs text-[#667085] mt-0.5">
              Bulk import your organization's employees and managers via CSV or Excel export.
            </p>
          </div>
        </div>

        {/* Top Actions: Template & Tabs */}
        <div className="mt-6 flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-[#E4EAF1]">
          <div className="flex items-center gap-2 p-1 bg-[#F1F5F9] rounded-xl text-xs font-bold">
            <button
              onClick={() => setMode('upload')}
              className={`px-3 py-1.5 rounded-lg transition-colors ${
                mode === 'upload' ? 'bg-white text-[#123B66] shadow-soft-xs' : 'text-[#667085]'
              }`}
            >
              Upload CSV File
            </button>
            <button
              onClick={() => setMode('paste')}
              className={`px-3 py-1.5 rounded-lg transition-colors ${
                mode === 'paste' ? 'bg-white text-[#123B66] shadow-soft-xs' : 'text-[#667085]'
              }`}
            >
              Paste CSV Text
            </button>
          </div>

          <button
            onClick={downloadSampleTemplate}
            className="flex items-center gap-1.5 text-xs font-bold text-[#3D78C5] hover:text-[#123B66] hover:underline"
          >
            <Download className="w-4 h-4" />
            <span>Download Sample CSV Template</span>
          </button>
        </div>

        {/* Input Area */}
        <div className="mt-5">
          {mode === 'upload' ? (
            <div
              onClick={() => fileInputRef.current?.click()}
              className="border-2 border-dashed border-[#CBD5E1] hover:border-[#3D78C5] rounded-3xl p-8 text-center cursor-pointer bg-[#F8FAFC] hover:bg-[#F1F5F9] transition-all"
            >
              <FileSpreadsheet className="w-12 h-12 text-[#3D78C5] mx-auto mb-3" />
              <p className="text-sm font-extrabold text-[#172033]">
                Click or drag & drop your CSV file here
              </p>
              <p className="text-xs text-[#667085] mt-1">
                Supports CSV columns: FullName, EmployeeId, Designation, Department, Email, Phone, Role, ManagerEmployeeId
              </p>
              <input
                ref={fileInputRef}
                type="file"
                accept=".csv,.txt"
                onChange={handleFileChange}
                className="hidden"
              />
            </div>
          ) : (
            <div className="space-y-2">
              <textarea
                rows={6}
                value={csvText}
                onChange={(e) => setCsvText(e.target.value)}
                placeholder="Paste CSV rows here (including header)..."
                className="w-full p-3.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-2xl text-xs font-mono text-[#172033] focus:outline-none focus:border-[#3D78C5] focus:bg-white"
              />
              <button
                type="button"
                onClick={() => parseCsvContent(csvText)}
                className="px-4 py-2 bg-[#123B66] text-white text-xs font-bold rounded-xl hover:bg-[#1a4a7f]"
              >
                Parse Rows
              </button>
            </div>
          )}
        </div>

        {errorMsg && (
          <div className="mt-4 p-3 bg-red-50 border border-red-200 rounded-xl flex items-center gap-2 text-xs text-red-700">
            <AlertCircle className="w-4 h-4 text-red-500 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}

        {parseErrors.length > 0 && !importSummary && (
          <div className="mt-4 p-3.5 bg-amber-50 border border-amber-200 rounded-2xl text-xs text-amber-900 space-y-1.5">
            <p className="font-bold flex items-center gap-1.5">
              <AlertCircle className="w-4 h-4 text-amber-600 shrink-0" />
              <span>{parseErrors.length} CSV row(s) skipped during parsing:</span>
            </p>
            <ul className="space-y-1 max-h-32 overflow-y-auto pl-5 list-disc">
              {parseErrors.map((err, i) => (
                <li key={`${err.employeeId}-${i}`}>
                  <strong className="font-mono">{err.employeeId}:</strong> {err.reason}
                </li>
              ))}
            </ul>
          </div>
        )}

        {importSummary && (
          <div className="mt-4 p-4 rounded-2xl bg-red-50 border border-red-200 text-xs text-red-900 space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-extrabold flex items-center gap-1.5">
                <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
                Import completed with {importSummary.errors.length} per-row error(s)
              </span>
              <span className="font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full">
                {importSummary.createdCount} Created
              </span>
            </div>
            <div className="max-h-44 overflow-y-auto bg-white border border-red-200 rounded-xl divide-y divide-red-100">
              {importSummary.errors.map((err, i) => (
                <div key={`${err.employeeId}-${i}`} className="px-3 py-2 flex items-start justify-between gap-3">
                  <span className="font-mono font-bold text-red-800 shrink-0">{err.employeeId}</span>
                  <span className="text-red-700 text-right">{err.reason}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Preview Section */}
        {parsedEmployees.length > 0 && (
          <div className="mt-6 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="text-xs font-extrabold text-[#172033]">
                  Ready to Import: {parsedEmployees.length} Members
                </span>
                <span className="text-[11px] font-bold text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded-full">
                  {parsedEmployees.filter((e) => e.isManager).length} Managers
                </span>
                <span className="text-[11px] font-bold text-blue-700 bg-blue-50 px-2 py-0.5 rounded-full">
                  {parsedEmployees.filter((e) => !e.isManager).length} Employees
                </span>
              </div>
            </div>

            <div className="max-h-60 overflow-y-auto border border-[#E4EAF1] rounded-2xl divide-y divide-[#E4EAF1]/70 bg-white">
              {parsedEmployees.map((emp) => (
                <div key={emp.employeeId} className="p-3 flex items-center justify-between text-xs hover:bg-[#F8FAFC]">
                  <div className="flex items-center gap-3">
                    <UserAvatar
                      name={emp.fullName}
                      src={emp.avatarUrl}
                      size="sm"
                      className="border-[#E4EAF1]"
                    />
                    <div>
                      <div className="flex items-center gap-1.5">
                        <span className="font-extrabold text-[#172033]">{emp.fullName}</span>
                        <span className="font-mono text-[10px] bg-[#EAF2FB] text-[#123B66] px-1.5 py-0.2 rounded font-bold">
                          {emp.employeeId}
                        </span>
                      </div>
                      <span className="text-[11px] text-[#667085]">
                        {emp.designation} • {emp.department} {!emp.isManager && emp.manager ? `• Mgr: ${emp.manager}` : ''}
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <span
                      className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                        emp.isManager
                          ? 'bg-indigo-50 text-indigo-700 border border-indigo-200'
                          : 'bg-blue-50 text-blue-700 border border-blue-200'
                      }`}
                    >
                      {emp.isManager ? 'Manager' : 'Employee'}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Footer */}
        <div className="mt-6 flex items-center justify-between pt-4 border-t border-[#E4EAF1]">
          <p className="text-[11px] text-[#667085]">
            Imported accounts will be granted login access to the Attendance Hub.
          </p>

          <div className="flex items-center gap-2.5">
            <button
              onClick={resetAndClose}
              className="px-4 py-2.5 rounded-xl text-xs font-bold text-[#667085] hover:bg-[#F8FAFC]"
            >
              {importSummary ? 'Close' : 'Cancel'}
            </button>
            <button
              disabled={parsedEmployees.length === 0 || isProcessing}
              onClick={handleImport}
              className="px-6 py-2.5 rounded-xl text-xs font-extrabold text-white bg-[#123B66] hover:bg-[#1a4a7f] shadow-soft-xs disabled:opacity-50 flex items-center gap-2"
            >
              {isProcessing ? (
                <span>Importing...</span>
              ) : (
                <>
                  <CheckCircle2 className="w-4 h-4 text-[#F5C542]" />
                  <span>Confirm & Import ({parsedEmployees.length})</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
    </ModalPortal>
  );
};

