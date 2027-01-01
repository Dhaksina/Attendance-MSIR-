import React, { useEffect, useState, useMemo } from 'react';
import {
  Users,
  Plus,
  Search,
  Filter,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Edit2,
  UserX,
  UserCheck,
  X,
  Building2,
  Mail,
  Phone,
  Calendar,
  CalendarClock,
  CheckCircle2,
  Trash2,
  AlertTriangle,
  UserMinus,
  MapPin,
  ExternalLink,
  ShieldCheck,
  ShieldAlert,
  UserPlus,
  Briefcase,
  UserCheck2,
  Compass,
  CheckSquare,
  Square,
  Sparkles,
  Upload,
  Database,
  RotateCcw,
  Copy,
  Check,
} from 'lucide-react';
import { useAttendance } from '../context/AttendanceContext';
import { EmployeeDirectoryItem } from '../types';
import { EmployeeLocationModal } from '../components/attendance/EmployeeLocationModal';
import { EmployeeMonthlyCalendarView } from '../components/attendance/EmployeeMonthlyCalendarView';
import { BulkEmployeeUploadModal } from '../components/common/BulkEmployeeUploadModal';
import { ShiftAssignmentsModal } from '../components/employees/ShiftAssignmentsModal';
import { previewTenantGeofence } from '../utils/geofence';
import { isEmployeeAssignedToManager } from '../utils/managerScope';
import { getEmployeeGrossSalaryPaise } from '../utils/compOffHelpers';
import { fromPaise, tryParseExactInputPaise } from '../utils/moneyEngine';
import { getIstDateString } from '../utils/dateUtils';
import {
  ALL_CALIBRATION_DEPARTMENT_NAMES,
  getRolesForDepartment,
} from '../data/calibrationRoles';
import { ModalPortal, PageHeader, StatCard, StateBanner, UserAvatar } from '../components/ui';

export const EmployeeManagementPage: React.FC = () => {
  const [shiftAssignEmployee, setShiftAssignEmployee] = useState<EmployeeDirectoryItem | null>(null);
  const {
    employees,
    addEmployee,
    updateEmployee,
    deleteEmployee,
    toggleEmployeeStatus,
    toggleEmployeeGeofence: toggleGeofenceContext,
    resetEmployeePassword,
    importEmployees,
    clearAllData,
    addNotification,
    activeV21Policy,
  } = useAttendance();

  const [searchTerm, setSearchTerm] = useState('');
  const [departmentFilter, setDepartmentFilter] = useState('All');
  const [statusFilter, setStatusFilter] = useState<'All' | 'Active' | 'Inactive'>('All');
  const [geofenceFilter, setGeofenceFilter] = useState<'All' | 'Mandatory' | 'Exempted'>('All');
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [isUploadModalOpen, setIsUploadModalOpen] = useState(false);
  const [viewEmployee, setViewEmployee] = useState<EmployeeDirectoryItem | null>(null);

  useEffect(() => {
    if (!viewEmployee) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setViewEmployee(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [viewEmployee]);
  const [selectedLocationEmployee, setSelectedLocationEmployee] = useState<EmployeeDirectoryItem | null>(null);

  // Multi-select for bulk Geofence actions
  const [selectedEmployeeIds, setSelectedEmployeeIds] = useState<string[]>([]);

  // Edit Employee Modal State
  const [editTarget, setEditTarget] = useState<EmployeeDirectoryItem | null>(null);
  const [editForm, setEditForm] = useState({
    fullName: '',
    employeeId: '',
    designation: '',
    email: '',
    phone: '',
    department: '',
    isManager: false,
    managerEmployeeId: '',
    status: 'Active' as EmployeeDirectoryItem['status'],
    relievingDate: '',
    grossSalary: '',
    geofenceEnabled: true,
    assignedGeofence: 'Primary Office Geofence',
  });
  const [editSelectedSubordinateIds, setEditSelectedSubordinateIds] = useState<string[]>([]);
  const [editSubordinateSearchQuery, setEditSubordinateSearchQuery] = useState('');

  // Deactivate / Relieve Employee State
  const [deleteTarget, setDeleteTarget] = useState<EmployeeDirectoryItem | null>(null);
  const [relieveDate, setRelieveDate] = useState<string>(
    new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
  );
  const [relieveReason, setRelieveReason] = useState<string>('Resignation (Notice Period Served)');
  const [relieveNotes, setRelieveNotes] = useState<string>('');
  const [deactivateError, setDeactivateError] = useState<string | null>(null);
  const [isDeactivating, setIsDeactivating] = useState<boolean>(false);
  const [selectedWorkforceEmployee, setSelectedWorkforceEmployee] = useState<EmployeeDirectoryItem | null>(null);
  const [successBanner, setSuccessBanner] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [isResettingPasswordFor, setIsResettingPasswordFor] = useState<string | null>(null);
  const [resetPasswordError, setResetPasswordError] = useState<string | null>(null);
  const [tempPasswordModal, setTempPasswordModal] = useState<{
    employeeId: string;
    fullName: string;
    tempPassword: string;
    mode: 'reset' | 'create';
    warning?: string;
  } | null>(null);
  const [copiedTempPassword, setCopiedTempPassword] = useState<boolean>(false);

  const handleResetTempPassword = async (emp: { employeeId: string; fullName: string }) => {
    if (!emp?.employeeId || isResettingPasswordFor) return;
    setResetPasswordError(null);
    setErrorBanner(null);
    setIsResettingPasswordFor(emp.employeeId);
    try {
      const result = await resetEmployeePassword(emp.employeeId);
      setCopiedTempPassword(false);
      setTempPasswordModal({
        employeeId: emp.employeeId,
        fullName: emp.fullName || emp.employeeId,
        tempPassword: result.tempPassword,
        mode: 'reset',
        warning: result.warning,
      });
      setSuccessBanner(
        result.warning
          ? `One-time temporary password issued for ${emp.fullName} (${emp.employeeId}). ${result.warning}`
          : `One-time temporary password issued for ${emp.fullName} (${emp.employeeId}). Active sessions have been revoked.`
      );
    } catch (err: any) {
      const msg = err?.message || `Unable to reset password for ${emp.employeeId}.`;
      setResetPasswordError(msg);
      setErrorBanner(msg);
    } finally {
      setIsResettingPasswordFor(null);
    }
  };

  const handleCopyTempPassword = async () => {
    if (!tempPasswordModal?.tempPassword) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(tempPasswordModal.tempPassword);
      } else {
        throw new Error('Clipboard API unavailable');
      }
      setCopiedTempPassword(true);
    } catch {
      try {
        const el = document.createElement('textarea');
        el.value = tempPasswordModal.tempPassword;
        el.setAttribute('readonly', '');
        el.style.position = 'fixed';
        el.style.opacity = '0';
        document.body.appendChild(el);
        el.select();
        document.execCommand('copy');
        document.body.removeChild(el);
        setCopiedTempPassword(true);
      } catch {
        setCopiedTempPassword(false);
      }
    }
  };

  // Helper to compute next sequential ID starting from EMP41001
  const getNextEmployeeId = (list: EmployeeDirectoryItem[]): string => {
    let maxNum = 41000;
    for (const emp of list) {
      const match = (emp.employeeId || '').match(/EMP(\d+)/i);
      if (match) {
        const num = parseInt(match[1], 10);
        if (!isNaN(num) && num > maxNum) {
          maxNum = num;
        }
      }
    }
    return `EMP${maxNum + 1}`;
  };

  // New Employee Form State with Password & Geofence Selection (Starts from EMP41001)
  const [showAddPassword, setShowAddPassword] = useState(false);
  const [form, setForm] = useState(() => ({
    employeeId: getNextEmployeeId(employees),
    fullName: '',
    email: '',
    phone: '',
    password: '',
    department: 'Mechanical & Mass Calibration',
    designation: 'Senior Mass Calibration Engineer',
    joiningDate: getIstDateString(),
    isManager: false,
    manager: '',
    grossSalary: '',
    status: 'Active' as EmployeeDirectoryItem['status'],
    geofenceEnabled: true,
    assignedGeofence: 'Primary Office Geofence',
  }));
  const [selectedSubordinateIds, setSelectedSubordinateIds] = useState<string[]>([]);
  const [subordinateSearchQuery, setSubordinateSearchQuery] = useState('');

  // Manager dropdown options keyed cleanly by immutable employeeId
  const managerEmployees = useMemo(() => {
    return employees.filter((emp) => (emp.isManager || emp.role === 'manager') && emp.status !== 'Inactive');
  }, [employees]);

  const allManagerOptions = useMemo(() => {
    return managerEmployees.map((emp) => emp.employeeId);
  }, [managerEmployees]);

  // Subordinates filtering for Add Modal
  const availableSubordinatesForAdd = useMemo(() => {
    return employees.filter((emp) => {
      if (!subordinateSearchQuery.trim()) return true;
      const q = subordinateSearchQuery.toLowerCase();
      return (
        emp.fullName.toLowerCase().includes(q) ||
        emp.employeeId.toLowerCase().includes(q) ||
        emp.department.toLowerCase().includes(q) ||
        emp.designation.toLowerCase().includes(q)
      );
    });
  }, [employees, subordinateSearchQuery]);

  // Subordinates filtering for Edit Modal
  const availableSubordinatesForEdit = useMemo(() => {
    if (!editTarget) return [];
    return employees
      .filter((emp) => emp.id !== editTarget.id)
      .filter((emp) => {
        if (!editSubordinateSearchQuery.trim()) return true;
        const q = editSubordinateSearchQuery.toLowerCase();
        return (
          emp.fullName.toLowerCase().includes(q) ||
          emp.employeeId.toLowerCase().includes(q) ||
          emp.department.toLowerCase().includes(q) ||
          emp.designation.toLowerCase().includes(q)
        );
      });
  }, [employees, editTarget, editSubordinateSearchQuery]);

  const toggleSubordinate = (id: string) => {
    setSelectedSubordinateIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const handleSelectAllSubordinates = () => {
    setSelectedSubordinateIds(availableSubordinatesForAdd.map((e) => e.employeeId));
  };

  const toggleEditSubordinate = (id: string) => {
    setEditSelectedSubordinateIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const handleSelectAllEditSubordinates = () => {
    setEditSelectedSubordinateIds(availableSubordinatesForEdit.map((e) => e.employeeId));
  };

  // Permitted Geofence location perimeters
  const geofencePerimeterOptions = [
    'Primary Office Geofence',
  ];

  const filteredEmployees = useMemo(() => {
    return employees.filter((emp) => {
      const matchSearch =
        emp.fullName.toLowerCase().includes(searchTerm.toLowerCase()) ||
        emp.employeeId.includes(searchTerm) ||
        emp.designation.toLowerCase().includes(searchTerm.toLowerCase()) ||
        emp.email.toLowerCase().includes(searchTerm.toLowerCase());

      const matchDept = departmentFilter === 'All' ? true : emp.department === departmentFilter;
      const matchStatus = statusFilter === 'All' ? true : emp.status === statusFilter;
      const matchGeofence =
        geofenceFilter === 'All'
          ? true
          : geofenceFilter === 'Mandatory'
          ? emp.geofenceEnabled !== false
          : emp.geofenceEnabled === false;

      return matchSearch && matchDept && matchStatus && matchGeofence;
    });
  }, [employees, searchTerm, departmentFilter, statusFilter, geofenceFilter]);

  const handleAddSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.fullName.trim() || !form.employeeId.trim()) return;

    const newEmpId = form.employeeId.trim().toUpperCase();
    const newFullName = form.fullName.trim();
    const newDesignation = form.designation.trim();

    setErrorBanner(null);
    if (employees.some((emp) => emp.employeeId.toUpperCase() === newEmpId)) {
      setErrorBanner(`Employee ID "${newEmpId}" already exists.`);
      return;
    }

    let parsedGrossPaise: number | undefined;
    if (form.grossSalary.trim()) {
      const gsCheck = tryParseExactInputPaise(form.grossSalary.trim(), {
        fieldName: 'Monthly Gross Salary',
        allowNegative: false,
        allowZero: true,
      });
      if (!gsCheck.ok) {
        setErrorBanner(`Invalid Monthly Gross Salary: ${gsCheck.error}`);
        return;
      }
      parsedGrossPaise = gsCheck.paise;
    }

    try {
      const res = await addEmployee({
        employeeId: newEmpId,
        fullName: newFullName,
        email: form.email.trim(),
        phone: form.phone.trim(),
        initialPassword: form.password.trim() || undefined,
        department: form.department,
        designation: newDesignation,
        joiningDate: form.joiningDate,
        isManager: form.isManager,
        role: form.isManager ? 'manager' : 'employee',
        managerEmployeeId: form.isManager ? null : form.manager || null,
        subordinateIds: form.isManager ? selectedSubordinateIds : [],
        status: form.status,
        ...(parsedGrossPaise !== undefined
          ? { grossSalary: fromPaise(parsedGrossPaise), grossSalaryPaise: parsedGrossPaise }
          : {}),
        geofenceEnabled: form.geofenceEnabled,
        assignedGeofence: form.geofenceEnabled ? form.assignedGeofence : 'Exempted / Flexible',
      });

      setCopiedTempPassword(false);
      setTempPasswordModal({
        employeeId: newEmpId,
        fullName: newFullName,
        tempPassword: res.tempPassword,
        mode: 'create',
      });
      setSuccessBanner(
        `Account ${newFullName} (${newEmpId}) provisioned securely. Copy the one-time temporary password from the credentials popup.`
      );
      setIsAddModalOpen(false);
      setSelectedSubordinateIds([]);
      setSubordinateSearchQuery('');
      setForm({
        employeeId: getNextEmployeeId([...employees, { employeeId: newEmpId } as any]),
        fullName: '',
        email: '',
        phone: '',
        password: '',
        department: 'Mechanical & Mass Calibration',
        designation: 'Senior Mass Calibration Engineer',
        joiningDate: getIstDateString(),
        isManager: false,
        manager: allManagerOptions[0] || '',
        grossSalary: '',
        status: 'Active',
        geofenceEnabled: true,
        assignedGeofence: 'Primary Office Geofence',
      });
    } catch (err: any) {
      setErrorBanner(`Error creating employee: ${err?.message || 'Request failed.'}`);
    }
  };

  const openEditModal = (emp: EmployeeDirectoryItem) => {
    setResetPasswordError(null);
    setEditTarget(emp);
    const isMgr = Boolean(emp.isManager || emp.role === 'manager');

    const currentSubIds = employees
      .filter((e) => e.id !== emp.id && isEmployeeAssignedToManager(e, emp.employeeId))
      .map((e) => e.employeeId);

    setEditSelectedSubordinateIds(currentSubIds);
    setEditSubordinateSearchQuery('');

    const existingGrossPaise = getEmployeeGrossSalaryPaise(emp);
    setEditForm({
      fullName: emp.fullName,
      employeeId: emp.employeeId,
      designation: emp.designation,
      email: emp.email,
      phone: emp.phone,
      department: emp.department,
      isManager: isMgr,
      managerEmployeeId: emp.managerEmployeeId || '',
      status: emp.status,
      relievingDate: emp.relievingDate || '',
      grossSalary: existingGrossPaise !== undefined ? String(fromPaise(existingGrossPaise)) : '',
      geofenceEnabled: emp.geofenceEnabled !== false,
      assignedGeofence: emp.assignedGeofence || 'Primary Office Geofence',
    });
  };

  const handleEditSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editTarget) return;

    setErrorBanner(null);
    let parsedEditGrossPaise: number | null = null;
    if (editForm.grossSalary.trim()) {
      const gsCheck = tryParseExactInputPaise(editForm.grossSalary.trim(), {
        fieldName: 'Monthly Gross Salary',
        allowNegative: false,
        allowZero: true,
      });
      if (!gsCheck.ok) {
        setErrorBanner(`Invalid Monthly Gross Salary: ${gsCheck.error}`);
        return;
      }
      parsedEditGrossPaise = gsCheck.paise;
    }

    try {
      const resolvedRelievingDate =
        editForm.status === 'Inactive'
          ? editForm.relievingDate || new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
          : null;
      await updateEmployee(editTarget.employeeId, {
        fullName: editForm.fullName.trim(),
        employeeId: editTarget.employeeId,
        designation: editForm.designation.trim(),
        email: editForm.email.trim(),
        phone: editForm.phone.trim(),
        department: editForm.department,
        isManager: editForm.isManager,
        role: editForm.isManager ? 'manager' : 'employee',
        managerEmployeeId: editForm.isManager ? null : editForm.managerEmployeeId || null,
        subordinateIds: editForm.isManager ? editSelectedSubordinateIds : [],
        status: editForm.status,
        relievingDate: resolvedRelievingDate,
        grossSalary: parsedEditGrossPaise !== null ? fromPaise(parsedEditGrossPaise) : null,
        grossSalaryPaise: parsedEditGrossPaise,
        geofenceEnabled: editForm.geofenceEnabled,
        assignedGeofence: editForm.geofenceEnabled ? editForm.assignedGeofence : 'Exempted / Flexible',
      });

      setSuccessBanner(
        `Employee profile for ${editForm.fullName} (${editTarget.employeeId}) updated cleanly.`
      );
      setEditTarget(null);
    } catch (err: any) {
      setErrorBanner(`Error updating employee: ${err?.message || 'Update failed.'}`);
    }
  };

  // 1-Click toggle Geofence requirement for any employee via secure Admin API
  const toggleEmployeeGeofence = async (id: string) => {
    const target = employees.find((e) => e.id === id);
    if (!target) return;
    setErrorBanner(null);
    try {
      const nextVal = target.geofenceEnabled === false;
      await toggleGeofenceContext(target.employeeId);
      setSuccessBanner(
        `Geofence requirement for ${target.fullName} is now ${nextVal ? 'Mandatory (Enabled)' : 'Exempted (Disabled)'}.`
      );
    } catch (err: any) {
      setErrorBanner(err?.message || `Unable to update geofence for ${target.fullName}.`);
    }
  };

  const handleBulkGeofence = async (enable: boolean) => {
    if (selectedEmployeeIds.length === 0) return;
    setErrorBanner(null);
    try {
      for (const id of selectedEmployeeIds) {
        const target = employees.find((e) => e.id === id);
        if (target) {
          await updateEmployee(target.employeeId, {
            geofenceEnabled: enable,
            assignedGeofence: enable
              ? 'Primary Office Geofence'
              : 'Exempted / Flexible',
          });
        }
      }
      setSuccessBanner(
        `Geofence verification has been ${enable ? 'Enabled (Mandatory)' : 'Disabled (Exempted)'} for ${
          selectedEmployeeIds.length
        } selected employees.`
      );
      setSelectedEmployeeIds([]);
    } catch (err: any) {
      setErrorBanner(err?.message || 'Unable to apply bulk geofence update.');
    }
  };

  const handleSelectAll = () => {
    if (selectedEmployeeIds.length === filteredEmployees.length) {
      setSelectedEmployeeIds([]);
    } else {
      setSelectedEmployeeIds(filteredEmployees.map((e) => e.id));
    }
  };

  const toggleSelectOne = (id: string) => {
    setSelectedEmployeeIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const handleToggleStatusClick = async (emp: EmployeeDirectoryItem) => {
    setErrorBanner(null);
    try {
      await toggleEmployeeStatus(emp.id);
    } catch (err: any) {
      setErrorBanner(err?.message || `Unable to update login status for ${emp.fullName}.`);
    }
  };

  const handleConfirmDelete = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!deleteTarget) return;

    const targetName = deleteTarget.fullName;
    const targetId = deleteTarget.employeeId;
    if (!relieveDate) {
      setDeactivateError('Relieving Date is required to deactivate and relieve this employee.');
      return;
    }

    setDeactivateError(null);
    setIsDeactivating(true);
    try {
      await deleteEmployee(deleteTarget.id, {
        relievingDate: relieveDate,
        relieveReason,
        relieveNotes: relieveNotes.trim() || undefined,
      });
      setSuccessBanner(
        `${targetName} (${targetId}) marked Inactive with relieving date ${relieveDate}. Audit history preserved.`
      );
      setDeleteTarget(null);
      if (viewEmployee?.id === deleteTarget.id) {
        setViewEmployee(null);
      }
    } catch (err: any) {
      setDeactivateError(err?.message || 'Unable to deactivate employee.');
    } finally {
      setIsDeactivating(false);
    }
  };

  const activeCount = employees.filter((e) => e.status === 'Active' || e.status === 'On Probation').length;
  const inactiveCount = employees.filter((e) => e.status === 'Inactive').length;
  const geofenceMandatoryCount = employees.filter((e) => e.geofenceEnabled !== false).length;
  const geofenceExemptedCount = employees.filter((e) => e.geofenceEnabled === false).length;

  if (selectedWorkforceEmployee) {
    return (
      <div className="pb-12">
        <EmployeeMonthlyCalendarView
          employee={selectedWorkforceEmployee}
          onBack={() => setSelectedWorkforceEmployee(null)}
          backLabel="Back to Employee Directory"
        />
      </div>
    );
  }

  return (
    <div className="space-y-5 animate-fade-in pb-12">
      {/* Toast Banners */}
      {errorBanner && (
        <StateBanner
          variant="error"
          title="Action Failed"
          message={errorBanner}
          onDismiss={() => setErrorBanner(null)}
        />
      )}

      {successBanner && (
        <StateBanner
          variant="success"
          title="Success"
          message={successBanner}
          onDismiss={() => setSuccessBanner(null)}
        />
      )}

      {/* Header */}
      <PageHeader
        title="Employee Directory & Geofence Settings"
        subtitle="Create employee accounts, assign reporting managers, configure geofence verification policies, and manage active logins."
        actions={
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={() => {
                setForm((prev) => ({
                  ...prev,
                  employeeId: getNextEmployeeId(employees),
                  manager: allManagerOptions.includes(prev.manager) ? prev.manager : (allManagerOptions[0] || ''),
                }));
                setIsAddModalOpen(true);
              }}
              className="min-h-[44px] px-4 py-2 rounded-[8px] font-semibold text-xs text-white bg-[#0F2D52] hover:bg-[#163F73] transition-colors inline-flex items-center justify-center gap-2"
            >
              <UserPlus className="w-4 h-4" />
              <span>Add Employee</span>
            </button>
          </div>
        }
      />

      {/* Workforce Summary KPIs */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        <StatCard
          label="Total Staff"
          value={employees.length}
          meta={`${activeCount} active · ${inactiveCount} inactive`}
          icon={<Users className="w-4 h-4" />}
          tone="info"
        />
        <StatCard
          label="Active Employees"
          value={activeCount}
          meta="Currently enabled logins"
          icon={<UserCheck className="w-4 h-4" />}
          tone="success"
        />
        <StatCard
          label="Geofence Mandatory"
          value={geofenceMandatoryCount}
          meta="Verified office boundary"
          icon={<ShieldCheck className="w-4 h-4" />}
          tone="neutral"
        />
        <StatCard
          label="Field / Exempted"
          value={geofenceExemptedCount}
          meta="Location pinning permitted"
          icon={<MapPin className="w-4 h-4" />}
          tone="warning"
        />
      </div>

      {/* Filter and Search Bar */}
      <div id="employee-directory-table" className="bg-white rounded-[12px] p-4 border border-[#E2E8F0] shadow-soft-xs flex flex-col xl:flex-row gap-3 items-center justify-between">
        <div className="relative w-full xl:max-w-md">
          <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-[#667085]" />
          <input
            type="text"
            placeholder="Search by employee name, ID, designation, or email..."
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className="w-full pl-10 pr-4 py-2.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm focus:outline-none focus:border-[#3D78C5] focus:bg-white"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2.5 w-full xl:w-auto">
          {/* Geofence Filter Tabs */}
          <div className="flex items-center p-1 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl">
            <span className="text-[10px] font-bold uppercase text-[#667085] px-2 hidden sm:inline">
              Geofence:
            </span>
            <button
              onClick={() => setGeofenceFilter('All')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors ${
                geofenceFilter === 'All'
                  ? 'bg-[#123B66] text-white shadow-soft-xs'
                  : 'text-[#667085] hover:text-[#172033]'
              }`}
            >
              All ({employees.length})
            </button>
            <button
              onClick={() => setGeofenceFilter('Mandatory')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors ${
                geofenceFilter === 'Mandatory'
                  ? 'bg-[#3D78C5] text-white shadow-soft-xs'
                  : 'text-[#667085] hover:text-[#3D78C5]'
              }`}
            >
              Required ({geofenceMandatoryCount})
            </button>
            <button
              onClick={() => setGeofenceFilter('Exempted')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors ${
                geofenceFilter === 'Exempted'
                  ? 'bg-amber-600 text-white shadow-soft-xs'
                  : 'text-[#667085] hover:text-amber-700'
              }`}
            >
              Exempted ({geofenceExemptedCount})
            </button>
          </div>

          {/* Account Status Filter */}
          <div className="flex items-center p-1 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl">
            <button
              onClick={() => setStatusFilter('All')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors ${
                statusFilter === 'All' ? 'bg-[#123B66] text-white shadow-soft-xs' : 'text-[#667085] hover:text-[#172033]'
              }`}
            >
              All Status
            </button>
            <button
              onClick={() => setStatusFilter('Active')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors ${
                statusFilter === 'Active' ? 'bg-emerald-600 text-white shadow-soft-xs' : 'text-[#667085] hover:text-emerald-700'
              }`}
            >
              Active ({activeCount})
            </button>
            <button
              onClick={() => setStatusFilter('Inactive')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors ${
                statusFilter === 'Inactive' ? 'bg-red-600 text-white shadow-soft-xs' : 'text-[#667085] hover:text-red-600'
              }`}
            >
              Inactive ({inactiveCount})
            </button>
          </div>

          <select
            value={departmentFilter}
            onChange={(e) => setDepartmentFilter(e.target.value)}
            className="px-3.5 py-2.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium text-[#172033] focus:outline-none focus:border-[#3D78C5]"
          >
            <option value="All">All Departments</option>
            {ALL_CALIBRATION_DEPARTMENT_NAMES.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Bulk Action Bar for Selected Employees */}
      {selectedEmployeeIds.length > 0 && (
        <div className="bg-[#123B66] text-white p-3.5 sm:p-4 rounded-2xl flex flex-wrap items-center justify-between gap-3 shadow-soft-md animate-fade-in">
          <div className="flex items-center gap-3">
            <span className="w-7 h-7 rounded-lg bg-white/20 flex items-center justify-center font-bold text-xs">
              {selectedEmployeeIds.length}
            </span>
            <span className="text-xs sm:text-sm font-bold">
              {selectedEmployeeIds.length} Employee{selectedEmployeeIds.length > 1 ? 's' : ''} Selected
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => handleBulkGeofence(true)}
              className="px-3.5 py-1.5 rounded-xl text-xs font-bold bg-[#3D78C5] hover:bg-[#2b64ad] text-white transition-colors flex items-center gap-1.5 shadow-soft-xs"
            >
              <ShieldCheck className="w-3.5 h-3.5 text-[#F5C542]" />
              <span>Enable Geofence for Selected</span>
            </button>

            <button
              onClick={() => handleBulkGeofence(false)}
              className="px-3.5 py-1.5 rounded-xl text-xs font-bold bg-white/10 hover:bg-white/20 text-white transition-colors flex items-center gap-1.5 border border-white/20"
            >
              <ShieldAlert className="w-3.5 h-3.5 text-amber-300" />
              <span>Exempt Selected from Geofence</span>
            </button>

            <button
              onClick={() => setSelectedEmployeeIds([])}
              className="px-2.5 py-1.5 rounded-xl text-xs text-white/70 hover:text-white"
            >
              Deselect
            </button>
          </div>
        </div>
      )}

      {/* Employee Table & Mobile Cards */}
      <div className="bg-white rounded-3xl border border-[#E4EAF1] shadow-soft-xs overflow-hidden">
        {/* Mobile Card View */}
        <div className="grid grid-cols-1 gap-3 p-4 md:hidden">
          {filteredEmployees.length > 0 && (
            <div className="flex items-center justify-between px-3 py-2 rounded-xl bg-[#F8FAFC] border border-[#E4EAF1] text-xs">
              <label className="inline-flex items-center gap-2 font-bold text-[#172033] cursor-pointer">
                <input
                  type="checkbox"
                  checked={
                    filteredEmployees.length > 0 &&
                    selectedEmployeeIds.length === filteredEmployees.length
                  }
                  onChange={handleSelectAll}
                  className="w-4 h-4 rounded text-[#123B66] focus:ring-[#123B66] cursor-pointer"
                />
                <span>Select All ({filteredEmployees.length})</span>
              </label>
              {selectedEmployeeIds.length > 0 && (
                <span className="font-mono font-bold text-[#3D78C5]">
                  {selectedEmployeeIds.length} selected
                </span>
              )}
            </div>
          )}
          {filteredEmployees.length === 0 ? (
            <div className="py-10 text-center text-[#667085] text-sm">
              No employees matching the current filters.
            </div>
          ) : (
            filteredEmployees.map((emp) => {
              const hasEmpCoords =
                typeof emp.todayCoordinates?.lat === 'number' &&
                typeof emp.todayCoordinates?.lng === 'number';
              const lat = hasEmpCoords ? emp.todayCoordinates!.lat : null;
              const lng = hasEmpCoords ? emp.todayCoordinates!.lng : null;
              const geo =
                lat !== null && lng !== null
                  ? previewTenantGeofence({
                      lat,
                      lng,
                      geofencePolicy: activeV21Policy?.geofencePolicy || null,
                    })
                  : null;
              const isInactive = emp.status === 'Inactive';
              const isGeofenceMandatory = emp.geofenceEnabled !== false;
              const isSelected = selectedEmployeeIds.includes(emp.id);
              const managerLabel = emp.isManager
                ? `Manager (${employees.filter((e) => isEmployeeAssignedToManager(e, emp.employeeId)).length} reports)`
                : emp.manager ||
                  (emp.managerEmployeeId
                    ? employees.find((m) => m.employeeId === emp.managerEmployeeId)?.fullName ||
                      emp.managerEmployeeId
                    : 'Unassigned');

              return (
                <div
                  key={`mobile-${emp.id}`}
                  onClick={() => setSelectedWorkforceEmployee(emp)}
                  className={`p-4 rounded-2xl border transition-all cursor-pointer space-y-3 ${
                    isSelected
                      ? 'bg-[#EAF2FB]/60 border-[#3D78C5]'
                      : isInactive
                      ? 'bg-red-50/20 border-[#E4EAF1] opacity-85'
                      : 'bg-[#F8FAFC] border-[#E4EAF1] hover:border-[#3D78C5] hover:bg-[#EAF2FB]/40'
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-start gap-3 min-w-0">
                      <div onClick={(e) => e.stopPropagation()} className="pt-1 shrink-0">
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => toggleSelectOne(emp.id)}
                          aria-label={`Select ${emp.fullName}`}
                          className="w-4 h-4 rounded text-[#123B66] focus:ring-[#123B66] cursor-pointer"
                        />
                      </div>
                      <UserAvatar
                        name={emp.fullName}
                        src={emp.avatarUrl}
                        size="md"
                        className={`rounded-xl ${
                          isInactive ? 'border-red-300 grayscale' : 'border-[#E4EAF1]'
                        }`}
                      />
                      <div className="min-w-0">
                        <p className="font-bold text-sm text-[#172033] truncate">{emp.fullName}</p>
                        <p className="text-[11px] font-mono font-bold text-[#3D78C5]">
                          {emp.employeeId} • {emp.designation}
                        </p>
                        <p className="text-[11px] text-[#667085] truncate">{emp.department}</p>
                        <p className="text-[11px] text-[#475569] truncate mt-0.5">
                          Mgr: <span className="font-semibold">{managerLabel}</span>
                        </p>
                      </div>
                    </div>

                    <span
                      className={`text-[10px] font-bold px-2 py-0.5 rounded-full shrink-0 border ${
                        emp.status === 'Active'
                          ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                          : emp.status === 'On Probation'
                          ? 'bg-amber-50 text-amber-700 border-amber-200'
                          : 'bg-red-50 text-red-600 border-red-200'
                      }`}
                    >
                      {emp.status}
                    </span>
                  </div>

                  {/* Mobile Geofence Policy & Live Punch GPS Strip */}
                  <div
                    onClick={(e) => e.stopPropagation()}
                    className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#E4EAF1]/70 text-xs"
                  >
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`text-[10px] font-extrabold uppercase tracking-wider px-2 py-0.5 rounded-md border inline-flex items-center gap-1 ${
                          isGeofenceMandatory
                            ? 'bg-blue-50 text-[#123B66] border-blue-200'
                            : 'bg-amber-50 text-amber-800 border-amber-200'
                        }`}
                      >
                        {isGeofenceMandatory ? (
                          <ShieldCheck className="w-3 h-3 text-[#3D78C5]" />
                        ) : (
                          <Compass className="w-3 h-3 text-amber-600" />
                        )}
                        <span>{isGeofenceMandatory ? 'Geofence: Required' : 'Geofence: Exempted'}</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => toggleEmployeeGeofence(emp.id)}
                        className="text-[11px] text-[#667085] hover:text-[#123B66] underline font-medium"
                      >
                        {isGeofenceMandatory ? 'Exempt' : 'Enforce'}
                      </button>
                    </div>

                    {emp.todayLocation ? (
                      <button
                        type="button"
                        onClick={() => setSelectedLocationEmployee(emp)}
                        className={`inline-flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1 rounded-lg transition-colors border ${
                          !isGeofenceMandatory || !geo?.hasConfiguredOfficeCoords
                            ? 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'
                            : geo.isWithin
                            ? 'bg-emerald-50 text-emerald-800 border-emerald-200 hover:bg-emerald-100'
                            : 'bg-amber-50 text-amber-800 border-amber-200 hover:bg-amber-100'
                        }`}
                      >
                        {!geo || geo.isWithin ? (
                          <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                        ) : (
                          <ShieldAlert className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                        )}
                        <span>
                          {!geo || !geo.hasConfiguredOfficeCoords
                            ? 'GPS Captured'
                            : geo.isWithin
                            ? `Within Geofence${geo.distance !== null ? ` (${geo.distance}m)` : ''}`
                            : `Outside Geofence${geo.distance !== null ? ` (${geo.distance}m)` : ''}`}
                        </span>
                      </button>
                    ) : (
                      <span className="text-[#667085] text-[11px]">
                        {emp.todayCheckIn ? 'Office HQ (Verified)' : 'No Punch Recorded'}
                      </span>
                    )}
                  </div>

                  <div
                    onClick={(e) => e.stopPropagation()}
                    className="flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t border-[#E4EAF1]"
                  >
                    <button
                      type="button"
                      onClick={() => setSelectedWorkforceEmployee(emp)}
                      className="px-3 py-1.5 rounded-xl bg-[#123B66] hover:bg-[#1a4a7f] text-white text-xs font-bold inline-flex items-center gap-1.5 transition-colors"
                    >
                      <Calendar className="w-3.5 h-3.5 text-[#F5C542]" />
                      <span>Attendance &amp; Leave</span>
                    </button>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          setResetPasswordError(null);
                          setViewEmployee(emp);
                        }}
                        className="p-1.5 rounded-lg text-[#667085] hover:text-[#3D78C5] hover:bg-white border border-[#E4EAF1] transition-colors"
                        title="Quick profile modal"
                      >
                        <Eye className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        disabled={isResettingPasswordFor === emp.employeeId}
                        onClick={() => void handleResetTempPassword(emp)}
                        className="p-1.5 rounded-lg text-[#667085] hover:text-amber-700 hover:bg-amber-50 border border-[#E4EAF1] transition-colors disabled:opacity-40"
                        title={`Reset one-time temporary password for ${emp.fullName}`}
                      >
                        <KeyRound className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setShiftAssignEmployee(emp)}
                        className="p-1.5 rounded-lg text-[#667085] hover:text-[#123B66] hover:bg-white border border-[#E4EAF1] transition-colors"
                        title="Manage shift assignments"
                      >
                        <CalendarClock className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={() => openEditModal(emp)}
                        className="p-1.5 rounded-lg text-[#667085] hover:text-[#123B66] hover:bg-white border border-[#E4EAF1] transition-colors"
                        title="Edit employee"
                      >
                        <Edit2 className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleToggleStatusClick(emp)}
                        className={`text-[11px] font-bold px-2.5 py-1 rounded-xl border transition-colors ${
                          isInactive
                            ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                            : 'bg-rose-50 text-rose-700 border-rose-200'
                        }`}
                      >
                        {isInactive ? 'Activate' : 'Deactivate'}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setDeactivateError(null);
                          setDeleteTarget(emp);
                          setRelieveDate(
                            emp.relievingDate ||
                              new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
                          );
                          setRelieveReason('Resignation (Notice Period Served)');
                          setRelieveNotes('');
                        }}
                        className="p-1.5 rounded-lg text-rose-500 hover:text-rose-700 hover:bg-rose-50 border border-[#E4EAF1] transition-colors"
                        title="Relieve / mark exit date"
                      >
                        <UserX className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="hidden md:block overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="bg-[#F8FAFC] border-b border-[#E4EAF1] text-xs font-bold text-[#667085] uppercase tracking-wider">
              <tr>
                <th className="py-4 px-4 w-10 text-center">
                  <input
                    type="checkbox"
                    checked={
                      filteredEmployees.length > 0 &&
                      selectedEmployeeIds.length === filteredEmployees.length
                    }
                    onChange={handleSelectAll}
                    className="w-4 h-4 rounded text-[#123B66] focus:ring-[#123B66] cursor-pointer"
                  />
                </th>
                <th className="py-4 px-4">Employee ID</th>
                <th className="py-4 px-6">Employee Details</th>
                <th className="py-4 px-6">Designation & Dept</th>
                <th className="py-4 px-6">Reporting Manager</th>
                <th className="py-4 px-6">Account Status</th>
                <th className="py-4 px-6">Geofence Policy & Punch</th>
                <th className="py-4 px-6 text-right whitespace-nowrap min-w-[190px]">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E4EAF1]/70">
              {filteredEmployees.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-12 text-center text-[#667085] text-sm">
                    No employees matching the current filters.
                  </td>
                </tr>
              ) : (
                filteredEmployees.map((emp) => {
                  const hasEmpCoords =
                    typeof emp.todayCoordinates?.lat === 'number' &&
                    typeof emp.todayCoordinates?.lng === 'number';
                  const lat = hasEmpCoords ? emp.todayCoordinates!.lat : null;
                  const lng = hasEmpCoords ? emp.todayCoordinates!.lng : null;
                  const geo =
                    lat !== null && lng !== null
                      ? previewTenantGeofence({
                          lat,
                          lng,
                          geofencePolicy: activeV21Policy?.geofencePolicy || null,
                        })
                      : null;
                  const isInactive = emp.status === 'Inactive';
                  const isGeofenceMandatory = emp.geofenceEnabled !== false;
                  const isSelected = selectedEmployeeIds.includes(emp.id);

                  return (
                    <tr
                      key={emp.id}
                      onClick={() => setSelectedWorkforceEmployee(emp)}
                      className={`hover:bg-[#EAF2FB]/40 transition-colors cursor-pointer group ${
                        isSelected
                          ? 'bg-[#EAF2FB]/50'
                          : isInactive
                          ? 'bg-red-50/20 opacity-80'
                          : ''
                      }`}
                    >
                      {/* Checkbox for Bulk Geofence selection */}
                      <td
                        className="py-4 px-4 text-center"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => toggleSelectOne(emp.id)}
                          aria-label={`Select ${emp.fullName}`}
                          className="w-4 h-4 rounded text-[#123B66] focus:ring-[#123B66] cursor-pointer"
                        />
                      </td>

                      {/* Employee ID */}
                      <td className="py-4 px-4 font-mono font-bold text-xs text-[#3D78C5] whitespace-nowrap">
                        {emp.employeeId}
                      </td>

                      {/* Employee Name, Email, Phone */}
                      <td className="py-4 px-6">
                        <div className="flex items-center gap-3">
                          <UserAvatar
                            name={emp.fullName}
                            src={emp.avatarUrl}
                            size="sm"
                            className={`w-9 h-9 rounded-xl ${
                              isInactive ? 'border-red-300 grayscale' : 'border-[#E4EAF1]'
                            }`}
                          />
                          <div>
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setSelectedWorkforceEmployee(emp);
                                }}
                                className="font-bold text-sm text-[#172033] group-hover:text-[#123B66] group-hover:underline text-left"
                              >
                                {emp.fullName}
                              </button>
                              {emp.isManager && (
                                <span className="text-[10px] font-bold text-indigo-700 bg-indigo-50 border border-indigo-200 px-2 py-0.5 rounded-full flex items-center gap-1 shadow-soft-2xs">
                                  <span>👔</span> Manager
                                </span>
                              )}
                              {isInactive && (
                                <span className="text-[10px] font-bold text-red-600 bg-red-100 px-1.5 py-0.2 rounded">
                                  Login Blocked
                                </span>
                              )}
                            </div>
                            <p className="text-xs text-[#667085]">{emp.email}</p>
                            <p className="text-[11px] text-[#667085]/80 font-mono">{emp.phone}</p>
                          </div>
                        </div>
                      </td>

                      {/* Designation & Department */}
                      <td className="py-4 px-6">
                        <p className="text-xs font-bold text-[#172033]">{emp.designation}</p>
                        <p className="text-xs text-[#667085] mt-0.5">{emp.department}</p>
                      </td>

                      {/* Reporting Manager (Requirement 3) */}
                      <td className="py-4 px-6 whitespace-nowrap">
                        {emp.isManager ? (
                          <div className="flex items-center gap-1.5 text-xs text-indigo-900 font-bold bg-indigo-50 border border-indigo-200 px-2.5 py-1 rounded-xl w-fit">
                            <UserCheck className="w-3.5 h-3.5 text-indigo-600" />
                            <span>
                              Manager ({employees.filter((e) => isEmployeeAssignedToManager(e, emp.employeeId)).length} reports)
                            </span>
                          </div>
                        ) : (
                          <div className="flex items-center gap-1.5 text-xs text-[#172033] font-medium bg-[#F8FAFC] border border-[#E4EAF1] px-2.5 py-1 rounded-xl w-fit">
                            <Briefcase className="w-3.5 h-3.5 text-[#3D78C5]" />
                            <span>
                              {emp.manager ||
                                (emp.managerEmployeeId
                                  ? employees.find(
                                      (m) =>
                                        m.employeeId.toLowerCase() ===
                                        emp.managerEmployeeId!.toLowerCase()
                                    )?.fullName || emp.managerEmployeeId
                                  : 'Not Assigned')}
                            </span>
                          </div>
                        )}
                      </td>

                      {/* Account Status with 1-click Activate / Deactivate (Requirement 5) */}
                      <td className="py-4 px-6 whitespace-nowrap">
                        <div className="flex items-center gap-2">
                          <span
                            className={`text-xs font-bold px-2.5 py-1 rounded-full inline-flex items-center gap-1 ${
                              emp.status === 'Active'
                                ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                : emp.status === 'On Probation'
                                ? 'bg-amber-50 text-amber-700 border border-amber-200'
                                : 'bg-red-50 text-red-600 border border-red-200'
                            }`}
                          >
                            <span
                              className={`w-1.5 h-1.5 rounded-full ${
                                emp.status === 'Active'
                                  ? 'bg-emerald-500'
                                  : emp.status === 'On Probation'
                                  ? 'bg-amber-500'
                                  : 'bg-red-500'
                              }`}
                            />
                            {emp.status}
                          </span>

                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleToggleStatusClick(emp);
                            }}
                            className={`text-[11px] font-bold px-2 py-1 rounded-xl transition-colors border ${
                              isInactive
                                ? 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100 border-emerald-200'
                                : 'bg-rose-50 text-rose-700 hover:bg-rose-100 border-rose-200'
                            }`}
                            title={isInactive ? 'Activate account to allow login' : 'Deactivate account to block login'}
                          >
                            {isInactive ? 'Activate' : 'Deactivate'}
                          </button>
                        </div>
                      </td>

                      {/* Geofence Policy & Punch Status (Requirement 4 & User Request) */}
                      <td className="py-4 px-6 text-xs whitespace-nowrap">
                        <div className="space-y-1.5">
                          {/* Geofence Policy Badge & 1-Click Toggle for this Selected Employee */}
                          <div className="flex items-center gap-1.5">
                            <span
                              className={`text-[10px] font-extrabold uppercase tracking-wider px-2 py-0.5 rounded-md border flex items-center gap-1 ${
                                isGeofenceMandatory
                                  ? 'bg-blue-50 text-[#123B66] border-blue-200'
                                  : 'bg-amber-50 text-amber-800 border-amber-200'
                              }`}
                            >
                              {isGeofenceMandatory ? (
                                <ShieldCheck className="w-3 h-3 text-[#3D78C5]" />
                              ) : (
                                <Compass className="w-3 h-3 text-amber-600" />
                              )}
                              <span>{isGeofenceMandatory ? 'Geofence: Required' : 'Geofence: Exempted'}</span>
                            </span>

                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleEmployeeGeofence(emp.id);
                              }}
                              className="text-[10px] text-[#667085] hover:text-[#123B66] underline font-medium"
                              title={
                                isGeofenceMandatory
                                  ? 'Click to exempt this employee from Geofence'
                                  : 'Click to require Geofence for this employee'
                              }
                            >
                              {isGeofenceMandatory ? 'Exempt' : 'Enforce'}
                            </button>
                          </div>

                          {/* Live Punch Verification */}
                          {emp.todayLocation ? (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setSelectedLocationEmployee(emp);
                              }}
                              className={`flex items-center gap-1.5 text-xs font-semibold px-2 py-0.5 rounded-lg transition-colors border max-w-[210px] text-left ${
                                !isGeofenceMandatory || !geo?.hasConfiguredOfficeCoords
                                  ? 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                                  : geo.isWithin
                                  ? 'bg-emerald-50 text-emerald-800 border-emerald-200 hover:bg-emerald-100'
                                  : 'bg-amber-50 text-amber-800 border-amber-200 hover:bg-amber-100'
                              }`}
                              title={
                                lat !== null && lng !== null
                                  ? `Click to inspect coordinates (${lat}° N, ${lng}° E) on map`
                                  : 'Click to inspect punch location'
                              }
                            >
                              {!geo || geo.isWithin ? (
                                <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 flex-shrink-0" />
                              ) : (
                                <ShieldAlert className="w-3.5 h-3.5 text-amber-600 flex-shrink-0" />
                              )}
                              <div className="truncate">
                                {!geo || !geo.hasConfiguredOfficeCoords ? (
                                  <span>GPS Captured</span>
                                ) : (
                                  <>
                                    <span>{geo.isWithin ? 'Within Geofence' : 'Outside Geofence'}</span>
                                    {geo.distance !== null && (
                                      <span className="text-[10px] text-slate-500 ml-1">({geo.distance}m)</span>
                                    )}
                                  </>
                                )}
                              </div>
                            </button>
                          ) : (
                            <span className="text-[#667085] text-[11px] block">
                              {emp.todayCheckIn ? 'Office HQ (Verified)' : 'No Punch Recorded'}
                            </span>
                          )}
                        </div>
                      </td>

                      {/* Actions */}
                      <td
                        className="py-4 px-6 text-right whitespace-nowrap"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => setSelectedWorkforceEmployee(emp)}
                            className="px-2.5 py-1.5 rounded-xl text-xs font-bold text-white bg-[#123B66] hover:bg-[#1a4a7f] transition-colors inline-flex items-center gap-1.5"
                            title={`Open full attendance, leave & comp-off view for ${emp.fullName}`}
                          >
                            <Calendar className="w-3.5 h-3.5 text-[#F5C542]" />
                            <span>View Details</span>
                          </button>

                          <button
                            onClick={() => {
                              setResetPasswordError(null);
                              setViewEmployee(emp);
                            }}
                            className="p-1.5 rounded-lg text-[#667085] hover:text-[#3D78C5] hover:bg-[#EAF2FB] transition-colors"
                            title="View employee profile details"
                          >
                            <Eye className="w-4 h-4" />
                          </button>

                          <button
                            type="button"
                            disabled={isResettingPasswordFor === emp.employeeId}
                            onClick={() => void handleResetTempPassword(emp)}
                            className="p-1.5 rounded-lg text-[#667085] hover:text-amber-700 hover:bg-amber-50 transition-colors disabled:opacity-40"
                            title={`Reset one-time temporary password for ${emp.fullName}`}
                          >
                            <KeyRound className="w-4 h-4" />
                          </button>

                          <button
                            type="button"
                            onClick={() => setShiftAssignEmployee(emp)}
                            className="p-1.5 rounded-lg text-[#667085] hover:text-[#123B66] hover:bg-[#F1F5F9] transition-colors"
                            title="Manage shift assignments"
                          >
                            <CalendarClock className="w-4 h-4" />
                          </button>
                          <button
                            onClick={() => openEditModal(emp)}
                            className="p-1.5 rounded-lg text-[#667085] hover:text-[#123B66] hover:bg-[#F1F5F9] transition-colors"
                            title="Edit employee details, manager, and geofence"
                          >
                            <Edit2 className="w-4 h-4" />
                          </button>

                          <button
                            onClick={() => {
                              setDeactivateError(null);
                              setDeleteTarget(emp);
                              setRelieveDate(
                                emp.relievingDate ||
                                  new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
                              );
                              setRelieveReason('Resignation (Notice Period Served)');
                              setRelieveNotes('');
                            }}
                            className="p-1.5 rounded-lg text-rose-500 hover:text-rose-700 hover:bg-rose-50 transition-colors"
                            title={`Deactivate / relieve ${emp.fullName}`}
                          >
                            <UserX className="w-4 h-4" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* 2. Employee Creation Modal with Geofence Selection (Requirement 2, 3, 4) */}
      {isAddModalOpen && (
        <ModalPortal>
        <div className="fixed inset-0 z-[60] bg-black/40 backdrop-blur-sm flex items-center justify-center p-4 animate-fade-in">
          <div className="bg-white rounded-3xl p-6 sm:p-8 max-w-xl w-full border border-[#E4EAF1] shadow-soft-xl relative max-h-[92vh] overflow-y-auto">
            <button
              onClick={() => setIsAddModalOpen(false)}
              className="absolute top-6 right-6 p-2 rounded-full bg-[#F8FAFC] text-[#667085] hover:bg-[#EAF2FB] transition-colors"
            >
              <X className="w-5 h-5" />
            </button>

            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
              <div>
                <span className="text-xs font-bold uppercase tracking-wider text-[#3D78C5]">
                  HR Administrator
                </span>
                <h3 className="text-xl font-extrabold text-[#172033] tracking-tight mt-1">
                  Create New Employee Account
                </h3>
                <p className="text-xs text-[#667085] mt-1">
                  Enter credentials, calibration division, and assign reporting manager & geofence policy.
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setIsAddModalOpen(false);
                  setIsUploadModalOpen(true);
                }}
                className="self-start sm:self-auto text-xs font-bold text-[#3D78C5] bg-[#EAF2FB] hover:bg-[#d6e7f8] px-3 py-1.5 rounded-xl transition-colors flex items-center gap-1.5"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>Upload CSV</span>
              </button>
            </div>

            <form onSubmit={handleAddSubmit} className="space-y-4 mt-6">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                {/* Employee Name */}
                <div>
                  <label className="text-xs font-bold text-[#172033] block mb-1">
                    Employee Name <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="text"
                    placeholder="e.g. Maya Krishnan"
                    value={form.fullName}
                    onChange={(e) => setForm({ ...form, fullName: e.target.value })}
                    required
                    className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm focus:outline-none focus:border-[#3D78C5]"
                  />
                </div>

                {/* Employee ID */}
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-xs font-bold text-[#172033]">
                      Employee ID <span className="text-red-500">*</span>
                    </label>
                    <span className="text-[10px] text-[#3D78C5] font-semibold">Starts with EMP41001</span>
                  </div>
                  <input
                    type="text"
                    placeholder="e.g. EMP41001"
                    value={form.employeeId}
                    onChange={(e) => setForm({ ...form, employeeId: e.target.value.toUpperCase() })}
                    required
                    className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-mono focus:outline-none focus:border-[#3D78C5] uppercase"
                  />
                </div>

                {/* Department (Calibration Division) */}
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-xs font-bold text-[#172033]">
                      Department <span className="text-red-500">*</span>
                    </label>
                    <span className="text-[10px] text-[#3D78C5] font-semibold">Calibration Division</span>
                  </div>
                  <select
                    value={form.department}
                    onChange={(e) => {
                      const newDept = e.target.value;
                      const roles = getRolesForDepartment(newDept);
                      setForm({
                        ...form,
                        department: newDept,
                        designation: roles[0] || form.designation,
                      });
                    }}
                    className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium focus:outline-none focus:border-[#3D78C5]"
                  >
                    {ALL_CALIBRATION_DEPARTMENT_NAMES.map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
                  </select>
                </div>

                {/* Designation / Role Title */}
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-xs font-bold text-[#172033]">
                      Designation / Role Title <span className="text-red-500">*</span>
                    </label>
                    <span className="text-[10px] text-[#3D78C5] font-semibold">Calibration Role</span>
                  </div>
                  <select
                    value={form.designation}
                    onChange={(e) => setForm({ ...form, designation: e.target.value })}
                    className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium focus:outline-none focus:border-[#3D78C5]"
                  >
                    {getRolesForDepartment(form.department).map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                    {!getRolesForDepartment(form.department).includes(form.designation) && form.designation && (
                      <option value={form.designation}>{form.designation}</option>
                    )}
                  </select>
                </div>

                {/* Email ID */}
                <div>
                  <label className="text-xs font-bold text-[#172033] block mb-1">
                    Email ID <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="email"
                    placeholder="e.g. maya.k@atenhr.com"
                    value={form.email}
                    onChange={(e) => setForm({ ...form, email: e.target.value })}
                    required
                    className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm focus:outline-none focus:border-[#3D78C5]"
                  />
                </div>

                {/* Monthly Gross Salary (Optional, for Comp Off payout ÷ 30) */}
                <div>
                  <label className="text-xs font-bold text-[#172033] block mb-1">
                    Monthly Gross Salary (₹)
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    placeholder="e.g. 30000"
                    value={form.grossSalary}
                    onChange={(e) => setForm({ ...form, grossSalary: e.target.value })}
                    className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-mono focus:outline-none focus:border-[#3D78C5]"
                  />
                </div>

                {/* Phone Number */}
                <div>
                  <label className="text-xs font-bold text-[#172033] block mb-1">
                    Phone Number <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="tel"
                    placeholder="+91 98000 12345"
                    value={form.phone}
                    onChange={(e) => setForm({ ...form, phone: e.target.value })}
                    required
                    className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm focus:outline-none focus:border-[#3D78C5]"
                  />
                </div>

                {/* Employee Account Login Password (User Request) */}
                <div className="sm:col-span-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-2xl p-3.5 space-y-2">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <KeyRound className="w-4 h-4 text-[#3D78C5]" />
                      <label className="text-xs font-bold text-[#172033]">
                        Initial Temporary Password (Optional)
                      </label>
                    </div>
                    <span className="text-[10px] text-[#667085] font-mono">
                      Leave blank to auto-generate strong password
                    </span>
                  </div>
                  <div className="relative">
                    <input
                      type={showAddPassword ? 'text' : 'password'}
                      placeholder="Min 8 chars or leave blank to auto-generate"
                      value={form.password}
                      onChange={(e) => setForm({ ...form, password: e.target.value })}
                      className="w-full pl-3.5 pr-10 py-2.5 bg-white border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-mono focus:outline-none focus:border-[#3D78C5]"
                    />
                    <button
                      type="button"
                      onClick={() => setShowAddPassword(!showAddPassword)}
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-[#667085] hover:text-[#172033] p-1 transition-colors"
                      title={showAddPassword ? 'Hide password' : 'Show password'}
                    >
                      {showAddPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4 text-[#3D78C5]" />}
                    </button>
                  </div>
                  <p className="text-[11px] text-[#667085]">
                    Employee will sign in with Company Code + Employee ID ({form.employeeId}) + this password, and rotate it on first login.
                  </p>
                </div>

                {/* Manager Designation & Reporting Hierarchy (User Request: Yes / No option for Manager) */}
                <div className="sm:col-span-2 p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] space-y-3.5">
                  <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-bold text-[#172033]">
                          Is this employee a Manager?
                        </span>
                        <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-[#EAF2FB] text-[#123B66]">
                          Reporting Hierarchy
                        </span>
                      </div>
                      <p className="text-[11px] text-[#667085] mt-0.5">
                        Choose whether this employee has team members reporting under them or reports to another manager.
                      </p>
                    </div>

                    {/* Manager Yes / No Pill Selector */}
                    <div className="inline-flex items-center p-1 bg-white border border-[#E4EAF1] rounded-xl self-start sm:self-auto shadow-sm">
                      <button
                        type="button"
                        onClick={() => setForm({ ...form, isManager: false })}
                        className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${
                          !form.isManager
                            ? 'bg-[#123B66] text-white shadow-sm'
                            : 'text-[#667085] hover:text-[#172033]'
                        }`}
                      >
                        <UserCheck className="w-3.5 h-3.5" />
                        No
                      </button>
                      <button
                        type="button"
                        onClick={() => setForm({ ...form, isManager: true })}
                        className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${
                          form.isManager
                            ? 'bg-[#123B66] text-white shadow-sm'
                            : 'text-[#667085] hover:text-[#172033]'
                        }`}
                      >
                        <Briefcase className="w-3.5 h-3.5" />
                        Yes (Manager)
                      </button>
                    </div>
                  </div>

                  {!form.isManager ? (
                    /* When No: Select which manager this employee reports to */
                    <div className="pt-2 border-t border-[#E4EAF1]/70">
                      <label className="text-xs font-bold text-[#172033] block mb-1">
                        Assign Reporting Manager <span className="text-red-500">*</span>
                      </label>
                      <select
                        value={form.manager || ''}
                        onChange={(e) => setForm({ ...form, manager: e.target.value })}
                        className="w-full px-3 py-2 bg-white border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium text-[#172033] focus:outline-none focus:border-[#3D78C5]"
                      >
                        <option value="">No Manager / Executive Board</option>
                        {managerEmployees.map((mgr) => (
                          <option key={mgr.employeeId} value={mgr.employeeId}>
                            {mgr.fullName} ({mgr.employeeId})
                          </option>
                        ))}
                      </select>
                      <p className="text-[11px] text-[#667085] mt-1">
                        This reporting manager will oversee attendance regularizations and leave approvals for this employee.
                      </p>
                    </div>
                  ) : (
                    /* When Yes: Choose employees who report under this manager */
                    <div className="pt-3 border-t border-[#E4EAF1]/70 space-y-3">
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                        <div>
                          <label className="text-xs font-bold text-[#172033] block">
                            Choose Employees Under This Manager
                          </label>
                          <p className="text-[11px] text-[#667085]">
                            Select team members who will directly report to this manager.
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-bold text-[#123B66] bg-[#EAF2FB] px-2.5 py-1 rounded-lg">
                            {selectedSubordinateIds.length} Selected
                          </span>
                          <button
                            type="button"
                            onClick={handleSelectAllSubordinates}
                            className="text-xs font-semibold text-[#3D78C5] hover:text-[#123B66] px-2 py-1 hover:bg-white rounded-lg transition-colors"
                          >
                            Select All
                          </button>
                          {selectedSubordinateIds.length > 0 && (
                            <button
                              type="button"
                              onClick={() => setSelectedSubordinateIds([])}
                              className="text-xs font-semibold text-red-600 hover:text-red-700 px-2 py-1 hover:bg-white rounded-lg transition-colors"
                            >
                              Clear
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Search box for subordinates */}
                      <div className="relative">
                        <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-[#667085]" />
                        <input
                          type="text"
                          placeholder="Search employees by name, ID, or department..."
                          value={subordinateSearchQuery}
                          onChange={(e) => setSubordinateSearchQuery(e.target.value)}
                          className="w-full pl-8 pr-3 py-1.5 bg-white border border-[#E4EAF1] rounded-xl text-xs focus:outline-none focus:border-[#3D78C5]"
                        />
                      </div>

                      {/* Scrollable list of selectable employees */}
                      <div className="max-h-52 overflow-y-auto rounded-xl border border-[#E4EAF1] bg-white divide-y divide-[#E4EAF1]">
                        {availableSubordinatesForAdd.length === 0 ? (
                          <div className="p-4 text-center text-xs text-[#667085]">
                            No employees match your search.
                          </div>
                        ) : (
                          availableSubordinatesForAdd.map((emp) => {
                            const isSelected = selectedSubordinateIds.includes(emp.employeeId);
                            return (
                              <label
                                key={emp.employeeId}
                                className={`flex items-center gap-3 p-2.5 cursor-pointer transition-colors ${
                                  isSelected ? 'bg-[#F0F6FF]' : 'hover:bg-[#F8FAFC]'
                                }`}
                              >
                                <input
                                  type="checkbox"
                                  checked={isSelected}
                                  onChange={() => toggleSubordinate(emp.employeeId)}
                                  className="w-4 h-4 rounded text-[#123B66] border-[#E4EAF1] focus:ring-[#3D78C5] cursor-pointer"
                                />
                                <UserAvatar
                                  name={emp.fullName}
                                  src={emp.avatarUrl}
                                  size="xs"
                                  className="border-slate-200"
                                />
                                <div className="flex-1 min-w-0">
                                  <div className="flex items-center gap-2">
                                    <span className="text-xs font-bold text-[#172033] truncate">
                                      {emp.fullName}
                                    </span>
                                    <span className="text-[10px] font-mono px-1.5 py-0.2 rounded bg-slate-100 text-[#667085]">
                                      {emp.employeeId}
                                    </span>
                                    {emp.isManager && (
                                      <span className="text-[9px] font-bold px-1.5 py-0.2 rounded bg-amber-50 text-amber-700 border border-amber-200">
                                        Manager
                                      </span>
                                    )}
                                  </div>
                                  <p className="text-[11px] text-[#667085] truncate">
                                    {emp.designation} • {emp.department}
                                  </p>
                                </div>
                                <div className="text-right text-[10px] text-[#667085] hidden sm:block">
                                  <span>Currently: {emp.manager?.split('(')[0] || 'Unassigned'}</span>
                                </div>
                              </label>
                            );
                          })
                        )}
                      </div>
                      <p className="text-[11px] text-[#3D78C5] bg-[#EAF2FB] p-2 rounded-xl">
                        💡 All selected employees will automatically have their reporting manager updated to this new manager upon creation.
                      </p>
                    </div>
                  )}
                </div>

                {/* Dedicated Geofence Selection for this Employee (User Request) */}
                <div className="sm:col-span-2 p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2.5">
                      <div className="w-8 h-8 rounded-xl bg-[#EAF2FB] text-[#3D78C5] flex items-center justify-center flex-shrink-0">
                        <MapPin className="w-4 h-4" />
                      </div>
                      <div>
                        <label className="text-xs font-bold text-[#172033] block">
                          Geofence Verification for this Employee
                        </label>
                        <p className="text-[11px] text-[#667085]">
                          Specify whether this employee must punch within the permitted office location perimeter.
                        </p>
                      </div>
                    </div>

                    {/* Toggle Switch */}
                    <label className="relative inline-flex items-center cursor-pointer">
                      <input
                        type="checkbox"
                        checked={form.geofenceEnabled}
                        onChange={(e) => setForm({ ...form, geofenceEnabled: e.target.checked })}
                        className="sr-only peer"
                      />
                      <div className="w-11 h-6 bg-slate-300 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-[#123B66]"></div>
                    </label>
                  </div>

                  {form.geofenceEnabled ? (
                    <div className="pt-2 border-t border-[#E4EAF1]/70 grid grid-cols-1 sm:grid-cols-2 gap-3 animate-fade-in">
                      <div>
                        <label className="text-[11px] font-bold text-[#172033] block mb-1">
                          Permitted Geofence Perimeter
                        </label>
                        <select
                          value={form.assignedGeofence}
                          onChange={(e) => setForm({ ...form, assignedGeofence: e.target.value })}
                          className="w-full px-3 py-2 bg-white border border-[#E4EAF1] rounded-xl text-xs font-medium text-[#172033] focus:outline-none focus:border-[#3D78C5]"
                        >
                          {geofencePerimeterOptions.map((opt) => (
                            <option key={opt} value={opt}>
                              {opt}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="flex flex-col justify-center bg-emerald-50/80 border border-emerald-200 p-2.5 rounded-xl text-xs text-emerald-900">
                        <span className="font-bold flex items-center gap-1 text-[11px]">
                          <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
                          Strict 2km Verification Active
                        </span>
                        <span className="text-[10px] text-emerald-700 mt-0.5">
                          Attendance is validated against GPS coordinates when punching in/out.
                        </span>
                      </div>
                    </div>
                  ) : (
                    <div className="pt-2 border-t border-[#E4EAF1]/70 p-2.5 rounded-xl bg-amber-50/80 border border-amber-200 text-xs text-amber-900 flex items-center gap-2 animate-fade-in">
                      <AlertTriangle className="w-4 h-4 text-amber-600 flex-shrink-0" />
                      <div>
                        <span className="font-bold block text-[11px]">Geofence Exempted / Flexible Remote</span>
                        <span className="text-[10px] text-amber-700">
                          This employee is permitted to punch from client locations or remote sites without distance checks.
                        </span>
                      </div>
                    </div>
                  )}
                </div>

                {/* Status Toggle (Requirement 5) */}
                <div>
                  <label className="text-xs font-bold text-[#172033] block mb-1">Account Status</label>
                  <select
                    value={form.status}
                    onChange={(e) => setForm({ ...form, status: e.target.value as any })}
                    className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium focus:outline-none focus:border-[#3D78C5]"
                  >
                    <option value="Active">Active (Permitted to Log In)</option>
                    <option value="Inactive">Inactive (Login Blocked)</option>
                    <option value="On Probation">On Probation</option>
                  </select>
                </div>

                {/* Joining Date */}
                <div>
                  <label className="text-xs font-bold text-[#172033] block mb-1">Joining Date</label>
                  <input
                    type="date"
                    value={form.joiningDate}
                    onChange={(e) => setForm({ ...form, joiningDate: e.target.value })}
                    required
                    className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm focus:outline-none focus:border-[#3D78C5]"
                  />
                </div>
              </div>

              <div className="flex items-center justify-end gap-3 pt-4 border-t border-[#E4EAF1]">
                <button
                  type="button"
                  onClick={() => setIsAddModalOpen(false)}
                  className="px-4 py-2.5 rounded-xl text-xs font-bold text-[#667085] hover:bg-[#F8FAFC]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-6 py-2.5 rounded-xl font-bold text-xs text-white bg-[#123B66] hover:bg-[#194c80] transition-colors shadow-soft-xs"
                >
                  Create Employee Account
                </button>
              </div>
            </form>
          </div>
        </div>
        </ModalPortal>
      )}

      {/* Edit Employee & Reporting Manager & Geofence Modal */}
      {editTarget && (
        <ModalPortal>
        <div className="fixed inset-0 z-[60] bg-black/40 backdrop-blur-sm flex items-center justify-center p-4 animate-fade-in">
          <div className="bg-white rounded-3xl p-6 sm:p-8 max-w-xl w-full border border-[#E4EAF1] shadow-soft-xl relative max-h-[92vh] overflow-y-auto">
            <button
              onClick={() => setEditTarget(null)}
              className="absolute top-6 right-6 p-2 rounded-full bg-[#F8FAFC] text-[#667085] hover:bg-[#EAF2FB] transition-colors"
            >
              <X className="w-5 h-5" />
            </button>

            <div>
              <span className="text-xs font-bold uppercase tracking-wider text-[#3D78C5]">
                Account Management
              </span>
              <h3 className="text-xl font-extrabold text-[#172033] tracking-tight mt-1">
                Edit Employee & Geofence Policy
              </h3>
              <p className="text-xs text-[#667085] mt-1">
                Modify employee details, reassign reporting manager, or configure geofence verification rules.
              </p>
            </div>

            <form onSubmit={handleEditSubmit} className="space-y-4 mt-6">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div>
                  <label className="text-xs font-bold text-[#172033] block mb-1">Employee Name</label>
                  <input
                    type="text"
                    value={editForm.fullName}
                    onChange={(e) => setEditForm({ ...editForm, fullName: e.target.value })}
                    required
                    className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm focus:outline-none focus:border-[#3D78C5]"
                  />
                </div>

                <div>
                  <label className="text-xs font-bold text-[#172033] block mb-1">Employee ID (Immutable)</label>
                  <input
                    type="text"
                    value={editForm.employeeId}
                    readOnly
                    disabled
                    className="w-full px-3 py-2 bg-slate-100 border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-mono text-[#667085] cursor-not-allowed"
                  />
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-xs font-bold text-[#172033]">Department</label>
                    <span className="text-[10px] text-[#3D78C5] font-semibold">Calibration Division</span>
                  </div>
                  <select
                    value={editForm.department}
                    onChange={(e) => {
                      const newDept = e.target.value;
                      const roles = getRolesForDepartment(newDept);
                      setEditForm({
                        ...editForm,
                        department: newDept,
                        designation: roles[0] || editForm.designation,
                      });
                    }}
                    className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium focus:outline-none focus:border-[#3D78C5]"
                  >
                    {ALL_CALIBRATION_DEPARTMENT_NAMES.map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-xs font-bold text-[#172033]">Designation / Role</label>
                    <span className="text-[10px] text-[#3D78C5] font-semibold">Calibration Role</span>
                  </div>
                  <select
                    value={editForm.designation}
                    onChange={(e) => setEditForm({ ...editForm, designation: e.target.value })}
                    className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium focus:outline-none focus:border-[#3D78C5]"
                  >
                    {getRolesForDepartment(editForm.department).map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                    {!getRolesForDepartment(editForm.department).includes(editForm.designation) && editForm.designation && (
                      <option value={editForm.designation}>{editForm.designation}</option>
                    )}
                  </select>
                </div>

                <div>
                  <label className="text-xs font-bold text-[#172033] block mb-1">Email ID</label>
                  <input
                    type="email"
                    value={editForm.email}
                    onChange={(e) => setEditForm({ ...editForm, email: e.target.value })}
                    required
                    className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm focus:outline-none focus:border-[#3D78C5]"
                  />
                </div>

                <div>
                  <label className="text-xs font-bold text-[#172033] block mb-1">Phone Number</label>
                  <input
                    type="tel"
                    value={editForm.phone}
                    onChange={(e) => setEditForm({ ...editForm, phone: e.target.value })}
                    required
                    className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm focus:outline-none focus:border-[#3D78C5]"
                  />
                </div>

                <div>
                  <label className="text-xs font-bold text-[#172033] block mb-1">
                    Monthly Gross Salary (₹)
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    placeholder="Actual gross salary (required for Comp Off payout ÷ 30)"
                    value={editForm.grossSalary}
                    onChange={(e) => setEditForm({ ...editForm, grossSalary: e.target.value })}
                    className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-mono focus:outline-none focus:border-[#3D78C5]"
                  />
                </div>

                {/* Secure One-Time Password Reset */}
                <div className="sm:col-span-2 p-3.5 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] space-y-2.5">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div>
                      <label className="text-xs font-bold text-[#172033] flex items-center gap-1.5">
                        <KeyRound className="w-3.5 h-3.5 text-[#3D78C5]" />
                        <span>Account Credentials</span>
                      </label>
                      <p className="text-[11px] text-[#667085] mt-0.5">
                        Passwords are never stored in Firestore. Issue a one-time reset if locked out (revokes active sessions and forces change on next login).
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={!editTarget || isResettingPasswordFor === editTarget.employeeId}
                      onClick={() => editTarget && void handleResetTempPassword(editTarget)}
                      className="px-3.5 py-2 rounded-xl text-xs font-bold bg-[#123B66] text-white hover:bg-[#1a4a7f] whitespace-nowrap disabled:opacity-50"
                    >
                      {editTarget && isResettingPasswordFor === editTarget.employeeId
                        ? 'Resetting...'
                        : 'Reset Temp Password'}
                    </button>
                  </div>
                  {resetPasswordError && (
                    <div className="p-2.5 rounded-xl bg-red-50 border border-red-200 text-[11px] font-semibold text-red-700 flex items-center gap-2">
                      <AlertTriangle className="w-3.5 h-3.5 text-red-600 shrink-0" />
                      <span>{resetPasswordError}</span>
                    </div>
                  )}
                </div>

                {/* Manager Designation & Reporting Hierarchy (User Request: Yes / No option for Manager in Edit Modal) */}
                <div className="sm:col-span-2 p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] space-y-3.5">
                  <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-bold text-[#172033]">
                          Is this employee a Manager?
                        </span>
                        <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-[#EAF2FB] text-[#123B66]">
                          Reporting Hierarchy
                        </span>
                      </div>
                      <p className="text-[11px] text-[#667085] mt-0.5">
                        Configure whether this employee has team members reporting to them or reports to another manager.
                      </p>
                    </div>

                    {/* Manager Yes / No Pill Selector */}
                    <div className="inline-flex items-center p-1 bg-white border border-[#E4EAF1] rounded-xl self-start sm:self-auto shadow-sm">
                      <button
                        type="button"
                        onClick={() => setEditForm({ ...editForm, isManager: false })}
                        className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${
                          !editForm.isManager
                            ? 'bg-[#123B66] text-white shadow-sm'
                            : 'text-[#667085] hover:text-[#172033]'
                        }`}
                      >
                        <UserCheck className="w-3.5 h-3.5" />
                        No
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditForm({ ...editForm, isManager: true })}
                        className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${
                          editForm.isManager
                            ? 'bg-[#123B66] text-white shadow-sm'
                            : 'text-[#667085] hover:text-[#172033]'
                        }`}
                      >
                        <Briefcase className="w-3.5 h-3.5" />
                        Yes (Manager)
                      </button>
                    </div>
                  </div>

                  {!editForm.isManager ? (
                    /* When No: Select which manager this employee reports to */
                    <div className="pt-2 border-t border-[#E4EAF1]/70">
                      <label className="text-xs font-bold text-[#172033] block mb-1">
                        Assigned Reporting Manager
                      </label>
                      <select
                        value={editForm.managerEmployeeId}
                        onChange={(e) => setEditForm({ ...editForm, managerEmployeeId: e.target.value })}
                        className="w-full px-3 py-2 bg-white border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium text-[#172033] focus:outline-none focus:border-[#3D78C5]"
                      >
                        <option value="">No Manager / Executive Board</option>
                        {managerEmployees
                          .filter((m) => !editTarget || m.employeeId !== editTarget.employeeId)
                          .map((mgr) => (
                            <option key={mgr.employeeId} value={mgr.employeeId}>
                              {mgr.fullName} ({mgr.employeeId})
                            </option>
                          ))}
                      </select>
                      <p className="text-[11px] text-[#667085] mt-1">
                        This reporting manager will oversee attendance regularizations and leave approvals for this employee.
                      </p>
                    </div>
                  ) : (
                    /* When Yes: Choose employees who report under this manager */
                    <div className="pt-3 border-t border-[#E4EAF1]/70 space-y-3">
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                        <div>
                          <label className="text-xs font-bold text-[#172033] block">
                            Choose Employees Under This Manager
                          </label>
                          <p className="text-[11px] text-[#667085]">
                            Select team members who will directly report to {editForm.fullName || 'this manager'}.
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-bold text-[#123B66] bg-[#EAF2FB] px-2.5 py-1 rounded-lg">
                            {editSelectedSubordinateIds.length} Selected
                          </span>
                          <button
                            type="button"
                            onClick={handleSelectAllEditSubordinates}
                            className="text-xs font-semibold text-[#3D78C5] hover:text-[#123B66] px-2 py-1 hover:bg-white rounded-lg transition-colors"
                          >
                            Select All
                          </button>
                          {editSelectedSubordinateIds.length > 0 && (
                            <button
                              type="button"
                              onClick={() => setEditSelectedSubordinateIds([])}
                              className="text-xs font-semibold text-red-600 hover:text-red-700 px-2 py-1 hover:bg-white rounded-lg transition-colors"
                            >
                              Clear
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Search box for subordinates */}
                      <div className="relative">
                        <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-[#667085]" />
                        <input
                          type="text"
                          placeholder="Search employees by name, ID, or department..."
                          value={editSubordinateSearchQuery}
                          onChange={(e) => setEditSubordinateSearchQuery(e.target.value)}
                          className="w-full pl-8 pr-3 py-1.5 bg-white border border-[#E4EAF1] rounded-xl text-xs focus:outline-none focus:border-[#3D78C5]"
                        />
                      </div>

                      {/* Scrollable list of selectable employees */}
                      <div className="max-h-52 overflow-y-auto rounded-xl border border-[#E4EAF1] bg-white divide-y divide-[#E4EAF1]">
                        {availableSubordinatesForEdit.length === 0 ? (
                          <div className="p-4 text-center text-xs text-[#667085]">
                            No employees match your search.
                          </div>
                        ) : (
                          availableSubordinatesForEdit.map((emp) => {
                            const isSelected = editSelectedSubordinateIds.includes(emp.employeeId);
                            return (
                              <label
                                key={emp.employeeId}
                                className={`flex items-center gap-3 p-2.5 cursor-pointer transition-colors ${
                                  isSelected ? 'bg-[#F0F6FF]' : 'hover:bg-[#F8FAFC]'
                                }`}
                              >
                                <input
                                  type="checkbox"
                                  checked={isSelected}
                                  onChange={() => toggleEditSubordinate(emp.employeeId)}
                                  className="w-4 h-4 rounded text-[#123B66] border-[#E4EAF1] focus:ring-[#3D78C5] cursor-pointer"
                                />
                                <UserAvatar
                                  name={emp.fullName}
                                  src={emp.avatarUrl}
                                  size="xs"
                                  className="border-slate-200"
                                />
                                <div className="flex-1 min-w-0">
                                  <div className="flex items-center gap-2">
                                    <span className="text-xs font-bold text-[#172033] truncate">
                                      {emp.fullName}
                                    </span>
                                    <span className="text-[10px] font-mono px-1.5 py-0.2 rounded bg-slate-100 text-[#667085]">
                                      {emp.employeeId}
                                    </span>
                                    {emp.isManager && (
                                      <span className="text-[9px] font-bold px-1.5 py-0.2 rounded bg-amber-50 text-amber-700 border border-amber-200">
                                        Manager
                                      </span>
                                    )}
                                  </div>
                                  <p className="text-[11px] text-[#667085] truncate">
                                    {emp.designation} • {emp.department}
                                  </p>
                                </div>
                                <div className="text-right text-[10px] text-[#667085] hidden sm:block">
                                  <span>Currently: {emp.manager?.split('(')[0] || 'Unassigned'}</span>
                                </div>
                              </label>
                            );
                          })
                        )}
                      </div>
                      <p className="text-[11px] text-[#3D78C5] bg-[#EAF2FB] p-2 rounded-xl">
                        💡 Saving changes will immediately assign all selected employees to report to {editForm.fullName || 'this manager'}.
                      </p>
                    </div>
                  )}
                </div>

                {/* Geofence Selection in Edit Modal (User Request) */}
                <div className="sm:col-span-2 p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2.5">
                      <div className="w-8 h-8 rounded-xl bg-[#EAF2FB] text-[#3D78C5] flex items-center justify-center flex-shrink-0">
                        <MapPin className="w-4 h-4" />
                      </div>
                      <div>
                        <label className="text-xs font-bold text-[#172033] block">
                          Geofence Verification for this Employee
                        </label>
                        <p className="text-[11px] text-[#667085]">
                          Toggle whether {editForm.fullName || 'this employee'} is required to punch within permitted geofence.
                        </p>
                      </div>
                    </div>

                    {/* Toggle Switch */}
                    <label className="relative inline-flex items-center cursor-pointer">
                      <input
                        type="checkbox"
                        checked={editForm.geofenceEnabled}
                        onChange={(e) => setEditForm({ ...editForm, geofenceEnabled: e.target.checked })}
                        className="sr-only peer"
                      />
                      <div className="w-11 h-6 bg-slate-300 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-[#123B66]"></div>
                    </label>
                  </div>

                  {editForm.geofenceEnabled ? (
                    <div className="pt-2 border-t border-[#E4EAF1]/70 grid grid-cols-1 sm:grid-cols-2 gap-3 animate-fade-in">
                      <div>
                        <label className="text-[11px] font-bold text-[#172033] block mb-1">
                          Permitted Geofence Perimeter
                        </label>
                        <select
                          value={editForm.assignedGeofence}
                          onChange={(e) => setEditForm({ ...editForm, assignedGeofence: e.target.value })}
                          className="w-full px-3 py-2 bg-white border border-[#E4EAF1] rounded-xl text-xs font-medium text-[#172033] focus:outline-none focus:border-[#3D78C5]"
                        >
                          {geofencePerimeterOptions.map((opt) => (
                            <option key={opt} value={opt}>
                              {opt}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="flex flex-col justify-center bg-emerald-50/80 border border-emerald-200 p-2.5 rounded-xl text-xs text-emerald-900">
                        <span className="font-bold flex items-center gap-1 text-[11px]">
                          <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
                          Geofence Enforcement Active
                        </span>
                        <span className="text-[10px] text-emerald-700 mt-0.5">
                          GPS location must be verified within permitted distance when punching.
                        </span>
                      </div>
                    </div>
                  ) : (
                    <div className="pt-2 border-t border-[#E4EAF1]/70 p-2.5 rounded-xl bg-amber-50/80 border border-amber-200 text-xs text-amber-900 flex items-center gap-2 animate-fade-in">
                      <AlertTriangle className="w-4 h-4 text-amber-600 flex-shrink-0" />
                      <div>
                        <span className="font-bold block text-[11px]">Geofence Exempted / Flexible Remote</span>
                        <span className="text-[10px] text-amber-700">
                          This employee is allowed to punch from any location without distance warnings.
                        </span>
                      </div>
                    </div>
                  )}
                </div>

                {/* Status Toggle */}
                <div className="sm:col-span-2">
                  <label className="text-xs font-bold text-[#172033] block mb-1">
                    Account Status (Controls Login Access)
                  </label>
                  <select
                    value={editForm.status}
                    onChange={(e) => setEditForm({ ...editForm, status: e.target.value as any })}
                    className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium focus:outline-none focus:border-[#3D78C5]"
                  >
                    <option value="Active">Active (Permitted to Log In)</option>
                    <option value="Inactive">Inactive (Login Blocked by Administrator)</option>
                    <option value="On Probation">On Probation</option>
                  </select>
                </div>

                {editForm.status === 'Inactive' && (
                  <div className="sm:col-span-2">
                    <label className="text-xs font-bold text-[#172033] block mb-1">
                      Relieving Date
                    </label>
                    <input
                      type="date"
                      value={editForm.relievingDate}
                      onChange={(e) => setEditForm({ ...editForm, relievingDate: e.target.value })}
                      className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium focus:outline-none focus:border-[#3D78C5]"
                    />
                  </div>
                )}
              </div>

              <div className="flex items-center justify-end gap-3 pt-4 border-t border-[#E4EAF1]">
                <button
                  type="button"
                  onClick={() => setEditTarget(null)}
                  className="px-4 py-2.5 rounded-xl text-xs font-bold text-[#667085] hover:bg-[#F8FAFC]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-6 py-2.5 rounded-xl font-bold text-xs text-white bg-[#123B66] hover:bg-[#194c80] transition-colors shadow-soft-xs"
                >
                  Save Changes
                </button>
              </div>
            </form>
          </div>
        </div>
        </ModalPortal>
      )}

      {/* View Employee Detail Modal */}
      {viewEmployee && (
        <ModalPortal>
        <div
          className="fixed inset-0 z-[60] bg-black/40 backdrop-blur-sm flex items-center justify-center p-4 animate-fade-in"
          onClick={(e) => {
            if (e.target === e.currentTarget) setViewEmployee(null);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`Employee Details — ${viewEmployee.fullName}`}
            className="bg-white rounded-3xl p-6 sm:p-7 max-w-md w-full border border-[#E4EAF1] shadow-soft-xl relative"
          >
            <button
              type="button"
              onClick={() => setViewEmployee(null)}
              aria-label="Close employee profile"
              className="absolute top-5 right-5 p-1.5 rounded-full bg-[#F8FAFC] text-[#667085] hover:bg-[#EAF2FB] transition-colors"
            >
              <X className="w-5 h-5" />
            </button>

            <div className="flex items-center gap-4 pb-4 border-b border-[#E4EAF1]">
              <UserAvatar
                name={viewEmployee.fullName}
                src={viewEmployee.avatarUrl}
                size="xl"
                className="rounded-2xl border-[#E4EAF1]"
              />
              <div>
                <h4 className="font-bold text-lg text-[#172033]">{viewEmployee.fullName}</h4>
                <p className="text-xs text-[#3D78C5] font-mono">ID: {viewEmployee.employeeId}</p>
                <span className="inline-block mt-1 text-[10px] font-bold px-2 py-0.5 rounded-full bg-[#EAF2FB] text-[#3D78C5]">
                  {viewEmployee.designation}
                </span>
              </div>
            </div>

            <div className="space-y-2.5 py-4 text-xs">
              <div className="flex justify-between py-1.5 border-b border-[#E4EAF1]/50">
                <span className="text-[#667085]">Department:</span>
                <span className="font-bold text-[#172033]">{viewEmployee.department}</span>
              </div>
              <div className="flex justify-between py-1.5 border-b border-[#E4EAF1]/50">
                <span className="text-[#667085]">Email:</span>
                <span className="font-medium text-[#172033]">{viewEmployee.email}</span>
              </div>
              <div className="flex justify-between py-1.5 border-b border-[#E4EAF1]/50">
                <span className="text-[#667085]">Phone:</span>
                <span className="font-medium text-[#172033]">{viewEmployee.phone}</span>
              </div>
              <div className="flex justify-between py-1.5 border-b border-[#E4EAF1]/50 items-center">
                <span className="text-[#667085] flex items-center gap-1.5">
                  <KeyRound className="w-3.5 h-3.5 text-[#3D78C5]" />
                  <span>Login Password:</span>
                </span>
                <div className="flex items-center gap-2">
                  <span className="font-mono font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-md text-[11px]">
                    Protected (Firebase Auth)
                  </span>
                  <button
                    type="button"
                    disabled={isResettingPasswordFor === viewEmployee.employeeId}
                    onClick={() => void handleResetTempPassword(viewEmployee)}
                    className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-[#123B66] text-white hover:bg-[#1a4a7f] disabled:opacity-50"
                  >
                    {isResettingPasswordFor === viewEmployee.employeeId ? 'Resetting...' : 'Reset Password'}
                  </button>
                </div>
              </div>
              {resetPasswordError && (
                <div className="p-2.5 rounded-xl bg-red-50 border border-red-200 text-[11px] font-semibold text-red-700 flex items-center gap-2">
                  <AlertTriangle className="w-3.5 h-3.5 text-red-600 shrink-0" />
                  <span>{resetPasswordError}</span>
                </div>
              )}
              <div className="flex justify-between py-1.5 border-b border-[#E4EAF1]/50">
                <span className="text-[#667085]">Reporting Manager:</span>
                <span className="font-bold text-[#172033]">{viewEmployee.manager}</span>
              </div>
              {viewEmployee.isManager && (
                <div className="flex justify-between py-1.5 border-b border-[#E4EAF1]/50 items-center">
                  <span className="text-[#667085]">Role Type:</span>
                  <span className="font-bold text-amber-700 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded-md text-[11px] flex items-center gap-1">
                    <Briefcase className="w-3 h-3 text-amber-600" />
                    Reporting Manager ({employees.filter((e) => isEmployeeAssignedToManager(e, viewEmployee.employeeId)).length} direct reports)
                  </span>
                </div>
              )}
              <div className="flex justify-between py-1.5 border-b border-[#E4EAF1]/50">
                <span className="text-[#667085]">Geofence Policy:</span>
                <span
                  className={`font-bold ${
                    viewEmployee.geofenceEnabled !== false ? 'text-[#3D78C5]' : 'text-amber-600'
                  }`}
                >
                  {viewEmployee.geofenceEnabled !== false
                    ? `Mandatory (${viewEmployee.assignedGeofence || 'Configured Office Geofence'})`
                    : 'Exempted / Flexible Remote'}
                </span>
              </div>
              <div className="flex justify-between py-1.5 border-b border-[#E4EAF1]/50">
                <span className="text-[#667085]">Account Status:</span>
                <span
                  className={`font-bold ${
                    viewEmployee.status === 'Active' ? 'text-emerald-600' : 'text-red-600'
                  }`}
                >
                  {viewEmployee.status}
                </span>
              </div>
              {viewEmployee.relievingDate && (
                <div className="flex justify-between py-1.5 border-b border-[#E4EAF1]/50">
                  <span className="text-[#667085]">Relieving Date:</span>
                  <span className="font-mono font-bold text-rose-700">{viewEmployee.relievingDate}</span>
                </div>
              )}
              <div className="flex justify-between py-1.5">
                <span className="text-[#667085]">Today's Punch Status:</span>
                <span className="font-bold text-[#3D78C5]">
                  {viewEmployee.todayStatus} {viewEmployee.todayCheckIn ? `(${viewEmployee.todayCheckIn})` : ''}
                </span>
              </div>
            </div>

            <div className="flex items-center gap-2 pt-3 border-t border-[#E4EAF1]">
              <button
                type="button"
                onClick={() => {
                  const target = viewEmployee;
                  setViewEmployee(null);
                  setSelectedWorkforceEmployee(target);
                }}
                className="flex-1 py-2.5 rounded-xl bg-[#123B66] text-white hover:bg-[#1a4a7f] font-bold text-xs flex items-center justify-center gap-1.5 transition-colors"
              >
                <Calendar className="w-4 h-4 text-[#F5C542]" />
                <span>Full Attendance &amp; Leave</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const target = viewEmployee;
                  setViewEmployee(null);
                  openEditModal(target);
                }}
                className="flex-1 py-2.5 rounded-xl bg-[#EAF2FB] text-[#123B66] hover:bg-[#d5e7f9] font-bold text-xs flex items-center justify-center gap-1.5 transition-colors"
              >
                <Edit2 className="w-4 h-4" />
                <span>Edit Profile</span>
              </button>
              <button
                type="button"
                onClick={() => setViewEmployee(null)}
                className="flex-1 py-2.5 rounded-xl bg-[#123B66] text-white hover:bg-[#194c80] font-bold text-xs transition-colors"
              >
                Close
              </button>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}

      {/* Deactivate / Relieve Employee Modal */}
      <ShiftAssignmentsModal
        employee={shiftAssignEmployee}
        onClose={() => setShiftAssignEmployee(null)}
      />
      {deleteTarget && (
        <ModalPortal>
        <div className="fixed inset-0 z-[60] bg-black/50 backdrop-blur-sm flex items-center justify-center p-4 animate-fade-in">
          <form
            onSubmit={handleConfirmDelete}
            className="bg-white rounded-3xl p-6 sm:p-8 max-w-lg w-full border border-rose-100 shadow-soft-xl relative max-h-[92vh] overflow-y-auto"
          >
            <button
              type="button"
              onClick={() => {
                setDeleteTarget(null);
                setDeactivateError(null);
              }}
              className="absolute top-6 right-6 p-2 rounded-full bg-[#F8FAFC] text-[#667085] hover:bg-[#EAF2FB] transition-colors"
            >
              <X className="w-5 h-5" />
            </button>

            <div className="flex items-center gap-3">
              <div className="w-12 h-12 rounded-2xl bg-rose-100 text-rose-600 flex items-center justify-center shadow-soft-xs flex-shrink-0">
                <UserX className="w-6 h-6 text-rose-600" />
              </div>
              <div>
                <span className="text-xs font-bold uppercase tracking-wider text-rose-600">
                  Admin Workforce Action
                </span>
                <h3 className="text-xl font-extrabold text-[#172033] tracking-tight">
                  Deactivate &amp; Relieve Employee
                </h3>
              </div>
            </div>

            <div className="mt-5 p-4 rounded-2xl bg-rose-50/40 border border-rose-100 flex items-center gap-3.5">
              <UserAvatar
                name={deleteTarget.fullName}
                src={deleteTarget.avatarUrl}
                size="lg"
                className="rounded-xl border-[#E4EAF1]"
              />
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <h4 className="font-bold text-sm text-[#172033] truncate">
                    {deleteTarget.fullName}
                  </h4>
                  <span className="text-[11px] font-mono font-bold text-[#3D78C5] bg-[#EAF2FB] px-2 py-0.5 rounded-full flex-shrink-0">
                    ID: {deleteTarget.employeeId}
                  </span>
                </div>
                <p className="text-xs text-[#667085] mt-0.5">
                  {deleteTarget.designation} • {deleteTarget.department}
                </p>
                <p className="text-[11px] text-[#667085] mt-0.5">
                  Joining Date: <span className="font-medium text-[#172033]">{deleteTarget.joiningDate}</span>
                </p>
              </div>
            </div>

            <p className="text-xs text-[#667085] mt-4 leading-relaxed">
              This action sets <strong className="text-[#172033]">{deleteTarget.fullName}</strong> to <strong className="text-rose-700">Inactive</strong>, immediately revokes Firebase login sessions, and records the official relieving date while preserving all historical attendance, leave, and audit records.
            </p>

            <div className="mt-4 space-y-3">
              <div>
                <label className="text-xs font-bold text-[#172033] block mb-1">
                  Official Relieving Date <span className="text-red-500">*</span>
                </label>
                <input
                  type="date"
                  required
                  value={relieveDate}
                  onChange={(e) => setRelieveDate(e.target.value)}
                  className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium focus:outline-none focus:border-[#3D78C5]"
                />
              </div>

              <div>
                <label className="text-xs font-bold text-[#172033] block mb-1">
                  Exit / Deactivation Reason
                </label>
                <select
                  value={relieveReason}
                  onChange={(e) => setRelieveReason(e.target.value)}
                  className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium focus:outline-none focus:border-[#3D78C5]"
                >
                  <option value="Resignation (Notice Period Served)">Resignation (Notice Period Served)</option>
                  <option value="Contract Completion">Contract Completion</option>
                  <option value="Retirement">Retirement</option>
                  <option value="Termination / Policy Action">Termination / Policy Action</option>
                  <option value="Absconding / Unplanned Exit">Absconding / Unplanned Exit</option>
                </select>
              </div>

              <div>
                <label className="text-xs font-bold text-[#172033] block mb-1">
                  Handover / Audit Notes (Optional)
                </label>
                <textarea
                  rows={2}
                  value={relieveNotes}
                  onChange={(e) => setRelieveNotes(e.target.value)}
                  placeholder="Optional clearance, asset return, or payroll cutoff notes..."
                  className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs text-[#172033] focus:outline-none focus:border-[#3D78C5]"
                />
              </div>
            </div>

            {deactivateError && (
              <div className="mt-4 p-3 bg-red-50 border border-red-200 rounded-xl flex items-start gap-2 text-xs text-red-700">
                <AlertTriangle className="w-4 h-4 text-red-500 flex-shrink-0 mt-0.5" />
                <span className="font-semibold">{deactivateError}</span>
              </div>
            )}

            <div className="flex items-center justify-end gap-3 pt-5 mt-4 border-t border-[#E4EAF1]">
              <button
                type="button"
                disabled={isDeactivating}
                onClick={() => {
                  setDeleteTarget(null);
                  setDeactivateError(null);
                }}
                className="px-4 py-2.5 rounded-xl text-xs font-bold text-[#667085] hover:bg-[#F8FAFC] transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isDeactivating}
                className="px-5 py-2.5 rounded-xl font-bold text-xs text-white bg-rose-600 hover:bg-rose-700 shadow-soft-xs transition-colors flex items-center gap-1.5 disabled:opacity-50"
              >
                <UserX className="w-4 h-4" />
                <span>{isDeactivating ? 'Deactivating...' : 'Confirm Deactivate & Relieve'}</span>
              </button>
            </div>
          </form>
        </div>
        </ModalPortal>
      )}

      {/* Employee Location Map Viewer Modal */}
      <EmployeeLocationModal
        isOpen={!!selectedLocationEmployee}
        onClose={() => setSelectedLocationEmployee(null)}
        employee={selectedLocationEmployee}
      />

      {/* Bulk Employee & Manager Upload Modal */}
      <BulkEmployeeUploadModal
        isOpen={isUploadModalOpen}
        onClose={() => setIsUploadModalOpen(false)}
        existingManagers={managerEmployees}
        onImportComplete={async (imported) => {
          const res = await importEmployees(imported);
          if (res?.created?.length) {
            const creds = res.created.map((c) => `${c.employeeId}: ${c.tempPassword}`).join(' | ');
            setSuccessBanner(
              `Imported ${res.created.length} accounts (${res.errors?.length || 0} skipped). Temp passwords (save once): ${creds}`
            );
          }
          if (res?.errors?.length) {
            setErrorBanner(`Bulk import skipped ${res.errors.length} row(s). Review row details in the import window.`);
          }
          return res;
        }}
      />

      {/* One-Time Temporary Password Modal (Displayed once only; never saved in Firestore or logs) */}
      {tempPasswordModal && (
        <ModalPortal>
        <div className="fixed inset-0 z-[60] bg-black/50 backdrop-blur-sm flex items-center justify-center p-4 animate-fade-in">
          <div className="bg-white rounded-3xl p-6 sm:p-7 max-w-md w-full border border-[#E4EAF1] shadow-soft-xl relative space-y-4">
            <button
              type="button"
              onClick={() => {
                setTempPasswordModal(null);
                setCopiedTempPassword(false);
              }}
              className="absolute top-5 right-5 p-1.5 rounded-full bg-[#F8FAFC] text-[#667085] hover:bg-[#EAF2FB] transition-colors"
              aria-label="Close temporary password modal"
            >
              <X className="w-5 h-5" />
            </button>

            <div className="flex items-center gap-3">
              <div className="w-11 h-11 rounded-2xl bg-[#123B66] text-[#F5C542] flex items-center justify-center shrink-0">
                <KeyRound className="w-5 h-5" />
              </div>
              <div>
                <span className="text-[10px] font-extrabold uppercase tracking-wider text-[#3D78C5] block">
                  {tempPasswordModal.mode === 'create'
                    ? 'New Employee Provisioned'
                    : 'One-Time Password Reset'}
                </span>
                <h4 className="text-base font-extrabold text-[#172033]">
                  Temporary Password for {tempPasswordModal.fullName}
                </h4>
              </div>
            </div>

            <div className="p-3.5 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] space-y-2">
              <div className="flex items-center justify-between text-[11px] text-[#667085]">
                <span>Employee ID</span>
                <span className="font-mono font-bold text-[#123B66]">{tempPasswordModal.employeeId}</span>
              </div>
              <div className="flex items-center justify-between gap-2 pt-1 border-t border-[#E4EAF1]">
                <code
                  data-testid="temp-password-value"
                  className="font-mono font-extrabold text-sm text-[#172033] bg-white px-3 py-2 rounded-xl border border-[#E4EAF1] flex-1 select-all tracking-wider"
                >
                  {tempPasswordModal.tempPassword}
                </code>
                <button
                  type="button"
                  data-testid="copy-temp-password-btn"
                  onClick={() => void handleCopyTempPassword()}
                  className={`px-3 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 transition-colors shrink-0 ${
                    copiedTempPassword
                      ? 'bg-emerald-600 text-white'
                      : 'bg-[#123B66] text-white hover:bg-[#1a4a7f]'
                  }`}
                >
                  {copiedTempPassword ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedTempPassword ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
            </div>

            <div className="p-3 rounded-2xl bg-amber-50 border border-amber-200 text-[11px] text-amber-900 space-y-1">
              <p className="font-bold">Security Notice — Shown Once Only</p>
              <p>
                Copy and share this temporary password securely. Existing active sessions for{' '}
                <strong>{tempPasswordModal.employeeId}</strong> have been invalidated, and the employee will be
                required to choose a new personal password immediately on their next sign-in.
              </p>
            </div>

            {tempPasswordModal.warning && (
              <div
                data-testid="temp-password-warning"
                className="p-3 rounded-2xl bg-blue-50 border border-blue-200 text-[11px] text-blue-900 flex items-start gap-2"
              >
                <AlertTriangle className="w-4 h-4 text-blue-600 shrink-0 mt-0.5" />
                <span>{tempPasswordModal.warning}</span>
              </div>
            )}

            <div className="flex justify-end pt-1">
              <button
                type="button"
                onClick={() => {
                  setTempPasswordModal(null);
                  setCopiedTempPassword(false);
                }}
                className="px-5 py-2.5 rounded-xl text-xs font-bold bg-[#123B66] text-white hover:bg-[#194c80]"
              >
                Done &amp; Close
              </button>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}
    </div>
  );
};
