import React, { useMemo, useState } from 'react';
import {
  Download,
  FileSpreadsheet,
  Filter,
  Building2,
  UserCheck,
  Printer,
  Clock,
  CheckCircle2,
  AlertCircle,
  Calendar,
} from 'lucide-react';
import { useAttendance } from '../context/AttendanceContext';
import { useAuth } from '../context/AuthContext';
import { ALL_CALIBRATION_DEPARTMENT_NAMES } from '../data/calibrationRoles';
import { PageId } from '../types';
import { formatIsoDate, getAttendanceCycleRange, getCompanyNow, getCompanyNowParts } from '../utils/dateUtils';
import { resolvePolicyForDate } from '../utils/attendanceStatusEngine';
import { getAssignedEmployeesForManager } from '../utils/managerScope';
import {
  calculateAllEmployeesMonthlyAttendance,
  downloadFileBlob,
  formatMinutesToHoursText,
  generateMonthlyAttendanceCSV,
  generateMonthlyAttendanceXlsxBlob,
  MONTH_NAMES,
} from '../utils/monthlyAttendanceReport';
import { escapeXml } from '../utils/xlsxBuilder';
import { useHistoricalReportData } from '../utils/useHistoricalReportData';
import { PageHeader, StateBanner } from '../components/ui';

interface ReportsPageProps {
  onNavigate?: (page: PageId) => void;
}

export const ReportsPage: React.FC<ReportsPageProps> = ({ onNavigate }) => {
  const { user, role, companyId } = useAuth();
  const {
    employees,
    leaveRequests: operationalLeaves,
    regularizationRequests: operationalRegularizations,
    attendanceHistory: operationalAttendance,
    compOffCredits,
    attendanceCalendarPolicy,
    effectiveLeavePolicy,
    addNotification,
  } = useAttendance();

  const istInitial = useMemo(
    () => getCompanyNowParts(attendanceCalendarPolicy?.timezone),
    [attendanceCalendarPolicy?.timezone]
  );
  const [selectedYear, setSelectedYear] = useState<number>(() => istInitial.year);
  const [selectedMonth, setSelectedMonth] = useState<number>(() => istInitial.month);
  const {
    attendanceRecords: effectiveAttendanceHistory,
    leaveRequests: effectiveLeaveRequests,
    regularizationRequests: effectiveRegularizationRequests,
    isLoadingHistorical,
    historicalError,
    blockHistoricalReport,
    retryHistoricalLoad,
  } = useHistoricalReportData({
    companyId,
    role,
    employeeId: user?.employeeId,
    selectedYear,
    selectedMonth,
    calendarPolicy: attendanceCalendarPolicy,
    operationalAttendance,
    operationalLeaves,
    operationalRegularizations,
  });
  const [reportType, setReportType] = useState<
    'Attendance Summary' | 'Late Arrivals' | 'Leave Summary' | 'Missing Punches'
  >('Attendance Summary');
  const [department, setDepartment] = useState('All');
  const [selectedEmployee, setSelectedEmployee] = useState('All');
  const [statusFilter, setStatusFilter] = useState('All');
  const [uiPage, setUiPage] = useState(1);
  const UI_PAGE_SIZE = 50;

  // Role-scoped employee directory: Managers see strictly assigned staff; Admins see all company staff
  const scopedEmployees = useMemo(() => {
    const active = employees.filter((e) => e.status !== 'Inactive');
    if (role === 'manager' && user?.employeeId) {
      return getAssignedEmployeesForManager(active, user.employeeId);
    }
    if (role === 'employee' && user?.employeeId) {
      return active.filter((e) => e.employeeId.toLowerCase() === user.employeeId.toLowerCase());
    }
    return active;
  }, [employees, role, user?.employeeId]);

  const departments = useMemo(() => {
    const set = new Set<string>();
    scopedEmployees.forEach((e) => {
      if (e.department) set.add(e.department);
    });
    if (set.size === 0 && role === 'admin') {
      ALL_CALIBRATION_DEPARTMENT_NAMES.forEach((d) => set.add(d));
    }
    return Array.from(set).sort();
  }, [scopedEmployees, role]);

  const baseSummaries = useMemo(() => {
    return calculateAllEmployeesMonthlyAttendance({
      employees: scopedEmployees,
      year: selectedYear,
      month: selectedMonth - 1,
      leaves: effectiveLeaveRequests,
      regularizations: effectiveRegularizationRequests,
      historicalRecords: effectiveAttendanceHistory,
      department,
      employeeId: selectedEmployee,
      systemDate: getCompanyNow(attendanceCalendarPolicy?.timezone),
      calendarPolicy: attendanceCalendarPolicy,
      compOffCredits,
      leavePolicy: effectiveLeavePolicy,
    });
  }, [
    scopedEmployees,
    selectedYear,
    selectedMonth,
    effectiveLeaveRequests,
    effectiveRegularizationRequests,
    effectiveAttendanceHistory,
    department,
    selectedEmployee,
    attendanceCalendarPolicy,
    compOffCredits,
    effectiveLeavePolicy,
  ]);

  const filteredSummaries = useMemo(() => {
    return baseSummaries
      .filter((s) => {
        if (reportType === 'Late Arrivals' && s.lateArrivals + s.halfDays === 0) return false;
        if (
          reportType === 'Leave Summary' &&
          s.approvedPaidLeaveDays + s.approvedUnpaidLeaveDays + s.pendingLeaveDays + s.halfDays === 0
        ) {
          return false;
        }
        if (reportType === 'Missing Punches' && s.missingAttendanceRecords === 0) return false;

        if (statusFilter === 'Has Absences' && s.daysAbsent === 0) return false;
        if (statusFilter === 'Has Half Day / Late' && s.halfDays + s.lateArrivals === 0) return false;
        if (statusFilter === 'Zero Absences' && s.daysAbsent > 0) return false;
        return true;
      })
      .sort((a, b) => String(a.employeeId || '').localeCompare(String(b.employeeId || '')));
  }, [baseSummaries, reportType, statusFilter]);

  const totalUiPages = Math.max(1, Math.ceil(filteredSummaries.length / UI_PAGE_SIZE));
  const safeUiPage = Math.min(uiPage, totalUiPages);
  const paginatedSummaries = useMemo(
    () => filteredSummaries.slice((safeUiPage - 1) * UI_PAGE_SIZE, safeUiPage * UI_PAGE_SIZE),
    [filteredSummaries, safeUiPage]
  );

  const kpiStats = useMemo(() => {
    const count = filteredSummaries.length;
    const totalWorkDays = filteredSummaries[0]?.totalWorkingDays || 0;
    const avgRate =
      count > 0
        ? (
            filteredSummaries.reduce((acc, s) => acc + s.attendancePercentage, 0) / count
          ).toFixed(1)
        : '0.0';
    const avgMinutes =
      count > 0
        ? filteredSummaries.reduce((acc, s) => acc + s.totalWorkingMinutes, 0) / count
        : 0;
    const totalHalfAndLate = filteredSummaries.reduce(
      (acc, s) => acc + s.halfDays + s.lateArrivals,
      0
    );
    const totalLop = filteredSummaries.reduce((acc, s) => acc + s.lossOfPayDays, 0);
    return {
      count,
      totalWorkDays,
      avgRate,
      avgHoursText: formatMinutesToHoursText(avgMinutes),
      totalHalfAndLate,
      totalLop,
    };
  }, [filteredSummaries]);

  const selectedMonthName = MONTH_NAMES[selectedMonth - 1] || String(selectedMonth);

  const activeCycleRange = useMemo(
    () => {
      const periodPolicy = resolvePolicyForDate(
        attendanceCalendarPolicy,
        formatIsoDate(selectedYear, selectedMonth - 1, 15)
      );
      return getAttendanceCycleRange(
        selectedYear,
        selectedMonth - 1,
        periodPolicy.attendanceCycleStartDay ?? attendanceCalendarPolicy?.attendanceCycleStartDay ?? 1
      );
    },
    [selectedYear, selectedMonth, attendanceCalendarPolicy]
  );

  const activePeriodShiftLabel = useMemo(() => {
    if (!attendanceCalendarPolicy) return 'Shift: Not configured';
    const hasConfiguredShift = Boolean(
      (attendanceCalendarPolicy.shiftStart && attendanceCalendarPolicy.shiftEnd) ||
        (Array.isArray(attendanceCalendarPolicy.policyVersions) &&
          attendanceCalendarPolicy.policyVersions.some((v) => v.shiftStart && v.shiftEnd))
    );
    if (!hasConfiguredShift) return 'Shift: Not configured';

    const formatHhmm12 = (hhmm: string) => {
      const [hStr, mStr] = String(hhmm || '').split(':');
      const h = Number(hStr);
      const m = Number(mStr ?? 0);
      if (!Number.isFinite(h) || !Number.isFinite(m)) return hhmm;
      const suffix = h >= 12 ? 'PM' : 'AM';
      const hour12 = h % 12 === 0 ? 12 : h % 12;
      return `${String(hour12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${suffix}`;
    };

    const endPolicy = resolvePolicyForDate(
      attendanceCalendarPolicy,
      activeCycleRange.endDate || formatIsoDate(selectedYear, selectedMonth - 1, 15)
    );
    if (!endPolicy.shiftStart || !endPolicy.shiftEnd) return 'Shift: Not configured';
    const startLabel = formatHhmm12(endPolicy.shiftStart);
    const endLabel = formatHhmm12(endPolicy.shiftEnd);
    return `Shift: ${startLabel} – ${endLabel}`;
  }, [attendanceCalendarPolicy, activeCycleRange.endDate, selectedYear, selectedMonth]);

  const handleExportExcel = () => {
    if (blockHistoricalReport) return;
    if (filteredSummaries.length === 0) {
      addNotification('Export Skipped', 'No employee records match the selected report filters.', 'system');
      return;
    }
    const blob = generateMonthlyAttendanceXlsxBlob(
      filteredSummaries,
      selectedMonth - 1,
      selectedYear,
      true
    );
    const slug = reportType.replace(/\s+/g, '_');
    downloadFileBlob(
      blob,
      `MSIR_${slug}_${selectedMonthName}_${selectedYear}.xlsx`,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    addNotification(
      'Excel (.xlsx) Exported',
      `Downloaded ${reportType} report for ${selectedMonthName} ${selectedYear} (${filteredSummaries.length} staff).`,
      'system'
    );
  };

  const handleExportCSV = () => {
    if (blockHistoricalReport) return;
    if (filteredSummaries.length === 0) {
      addNotification('Export Skipped', 'No employee records match the selected report filters.', 'system');
      return;
    }
    const csv = generateMonthlyAttendanceCSV(filteredSummaries, selectedMonth - 1, selectedYear);
    const slug = reportType.replace(/\s+/g, '_');
    downloadFileBlob(
      csv,
      `MSIR_${slug}_${selectedMonthName}_${selectedYear}.csv`,
      'text/csv;charset=utf-8;'
    );
    addNotification(
      'CSV Exported',
      `Downloaded ${reportType} CSV for ${selectedMonthName} ${selectedYear}.`,
      'system'
    );
  };

  const handleExportPDF = () => {
    if (blockHistoricalReport) return;
    if (filteredSummaries.length === 0) {
      addNotification('Export Skipped', 'No employee records match the selected report filters.', 'system');
      return;
    }
    const win = window.open('', '_blank', 'width=1024,height=768');
    if (win) {
      const rowsHtml = filteredSummaries
        .map(
          (s) => `
          <tr>
            <td>${escapeXml(s.employeeId)}</td>
            <td>${escapeXml(s.employeeName)}</td>
            <td>${escapeXml(s.department)}</td>
            <td class="c">${s.daysPresent} / ${s.totalWorkingDays}${s.workedOffDays > 0 ? ` (+${s.workedOffDays} Off/Hol)` : ''}</td>
            <td class="c">${s.halfDays}</td>
            <td class="c">${s.lossOfPayDays}</td>
            <td class="c">${s.approvedPaidLeaveDays}</td>
            <td class="c">${escapeXml(s.totalWorkingHours)}</td>
            <td class="c">${s.attendancePercentage}%</td>
            <td class="c b">${s.totalPayableDays}</td>
          </tr>`
        )
        .join('');
      win.document.write(`<!DOCTYPE html>
<html>
<head>
<title>${escapeXml(reportType)} - ${escapeXml(selectedMonthName)} ${selectedYear}</title>
<style>
  body { font-family: Arial, sans-serif; color: #0f172a; padding: 24px; }
  h1 { font-size: 18px; color: #123B66; margin: 0 0 4px; }
  p { font-size: 12px; color: #475569; margin: 0 0 16px; }
  table { width: 100%; border-collapse: collapse; font-size: 11px; }
  th { background: #123B66; color: #fff; text-align: left; padding: 7px 6px; border: 1px solid #cbd5e1; }
  td { padding: 6px; border: 1px solid #cbd5e1; }
  td.c, th.c { text-align: center; }
  td.b { font-weight: bold; }
</style>
</head>
<body>
  <h1>AtomSI HRMS — ${escapeXml(reportType)} (${escapeXml(selectedMonthName)} ${selectedYear})</h1>
  <p>Generated ${escapeXml(getCompanyNowParts(attendanceCalendarPolicy?.timezone).dateStr)} (${escapeXml(attendanceCalendarPolicy?.timezone || 'Asia/Kolkata')}) | Period: ${escapeXml(activeCycleRange.startDate)} to ${escapeXml(activeCycleRange.endDate)} | Scope: ${filteredSummaries.length} Employee(s) | Avg Attendance: ${kpiStats.avgRate}%</p>
  <table>
    <thead>
      <tr>
        <th>ID</th><th>Employee Name</th><th>Department</th><th class="c">Present</th><th class="c">Half Day</th><th class="c">Absent</th><th class="c">Paid Leave</th><th class="c">Logged Hours</th><th class="c">Rate</th><th class="c">Payable</th>
      </tr>
    </thead>
    <tbody>${rowsHtml}</tbody>
  </table>
</body>
</html>`);
      win.document.close();
      setTimeout(() => win.print(), 250);
    } else {
      window.print();
    }
    addNotification(
      'PDF Print Ready',
      `Prepared printable ${reportType} (${filteredSummaries.length} employees).`,
      'system'
    );
  };

  return (
    <div className="space-y-5 animate-fade-in pb-12">
      {isLoadingHistorical && (
        <StateBanner
          variant="info"
          message={`Loading historical attendance, leave, and regularization records for ${selectedMonthName} ${selectedYear}...`}
        />
      )}
      {historicalError && (
        <StateBanner
          variant="error"
          message={historicalError}
          onRetry={retryHistoricalLoad}
        />
      )}

      {/* Header Banner */}
      <PageHeader
        title="Attendance Reports"
        subtitle={
          role === 'manager'
            ? 'Generate attendance & leave summaries scoped to your assigned team members.'
            : 'Generate, filter, and export company-wide attendance, leave, and hours reports.'
        }
        actions={
          <div className="flex items-center gap-2 flex-wrap">
            {onNavigate && (role === 'admin' || role === 'manager') && (
              <button
                type="button"
                onClick={() => onNavigate('monthly-reports')}
                className="min-h-[44px] px-3.5 py-2 rounded-[8px] font-semibold text-xs text-[#0F2D52] bg-[#EFF6FF] hover:bg-[#DBEAFE] border border-[#BFDBFE] transition-colors inline-flex items-center gap-1.5"
              >
                <Calendar className="w-4 h-4" />
                <span>Detailed Salary Audit</span>
              </button>
            )}
            <button
              type="button"
              onClick={handleExportPDF}
              disabled={blockHistoricalReport}
              className="min-h-[44px] px-3.5 py-2 rounded-[8px] font-semibold text-xs text-[#0F172A] bg-white hover:bg-[#F1F5F9] border border-[#CBD5E1] transition-colors inline-flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Printer className="w-4 h-4 text-[#0F2D52]" />
              <span>Export PDF</span>
            </button>
            <button
              type="button"
              onClick={handleExportCSV}
              disabled={blockHistoricalReport}
              className="min-h-[44px] px-3.5 py-2 rounded-[8px] font-semibold text-xs text-[#0F172A] bg-white hover:bg-[#F1F5F9] border border-[#CBD5E1] transition-colors inline-flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Download className="w-4 h-4 text-[#0F2D52]" />
              <span>Export CSV</span>
            </button>
            <button
              type="button"
              onClick={handleExportExcel}
              disabled={blockHistoricalReport}
              className="min-h-[44px] px-4 py-2 rounded-[8px] font-semibold text-xs text-white bg-[#0F2D52] hover:bg-[#163F73] transition-colors inline-flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <FileSpreadsheet className="w-4 h-4" />
              <span>Export Excel (.xlsx)</span>
            </button>
          </div>
        }
      />

      {/* Filters Panel */}
      <div className="bg-white rounded-[12px] p-5 border border-[#E2E8F0] space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#E2E8F0]">
          <div className="flex items-center gap-2">
            <Filter className="w-4 h-4 text-[#0F2D52]" />
            <h3 className="font-semibold text-sm text-[#0F172A]">Report Parameters &amp; Criteria</h3>
          </div>
          <span className="text-[11px] font-semibold text-[#1D4ED8] bg-[#EFF6FF] border border-[#BFDBFE] px-2.5 py-0.5 rounded-full">
            {selectedMonthName} {selectedYear}
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          <div>
            <label className="text-[11px] font-bold text-[#667085] uppercase tracking-wider block mb-1.5">
              Report Category
            </label>
            <select
              value={reportType}
              onChange={(e) => setReportType(e.target.value as any)}
              className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium text-[#172033] focus:outline-none focus:border-[#3D78C5]"
            >
              <option value="Attendance Summary">Attendance Summary</option>
              <option value="Late Arrivals">Late & Half-Day Arrivals</option>
              <option value="Leave Summary">Leave Summary</option>
              <option value="Missing Punches">Missing Punches Audit</option>
            </select>
          </div>

          <div>
            <label className="text-[11px] font-bold text-[#667085] uppercase tracking-wider block mb-1.5">
              Month
            </label>
            <select
              value={selectedMonth}
              onChange={(e) => setSelectedMonth(Number(e.target.value))}
              className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium text-[#172033] focus:outline-none focus:border-[#3D78C5]"
            >
              {MONTH_NAMES.map((name, idx) => (
                <option key={name} value={idx + 1}>
                  {name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="text-[11px] font-bold text-[#667085] uppercase tracking-wider block mb-1.5">
              Year
            </label>
            <select
              value={selectedYear}
              onChange={(e) => setSelectedYear(Number(e.target.value))}
              className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium text-[#172033] focus:outline-none focus:border-[#3D78C5]"
            >
              {[2025, 2026, 2027].map((yr) => (
                <option key={yr} value={yr}>
                  {yr}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="text-[11px] font-bold text-[#667085] uppercase tracking-wider block mb-1.5">
              Department
            </label>
            <div className="relative">
              <Building2 className="w-4 h-4 text-[#667085] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <select
                value={department}
                onChange={(e) => setDepartment(e.target.value)}
                className="w-full pl-9 pr-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium text-[#172033] focus:outline-none focus:border-[#3D78C5]"
              >
                <option value="All">All Departments</option>
                {departments.map((dept) => (
                  <option key={dept} value={dept}>
                    {dept}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label className="text-[11px] font-bold text-[#667085] uppercase tracking-wider block mb-1.5">
              Employee Scope
            </label>
            <div className="relative">
              <UserCheck className="w-4 h-4 text-[#667085] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <select
                value={selectedEmployee}
                onChange={(e) => setSelectedEmployee(e.target.value)}
                className="w-full pl-9 pr-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium text-[#172033] focus:outline-none focus:border-[#3D78C5]"
              >
                <option value="All">All Scoped Staff ({scopedEmployees.length})</option>
                {scopedEmployees.map((emp) => (
                  <option key={emp.employeeId} value={emp.employeeId}>
                    {emp.fullName} ({emp.employeeId})
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label className="text-[11px] font-bold text-[#667085] uppercase tracking-wider block mb-1.5">
              Condition Filter
            </label>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium text-[#172033] focus:outline-none focus:border-[#3D78C5]"
            >
              <option value="All">All Records</option>
              <option value="Zero Absences">Zero Absences</option>
              <option value="Has Absences">Has Absences (LOP)</option>
              <option value="Has Half Day / Late">Has Half Day / Late</option>
            </select>
          </div>
        </div>
      </div>

      {/* Real Computed Metrics Cards */}
      {!blockHistoricalReport && (
      <>
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 sm:gap-5">
        <div className="bg-white rounded-2xl p-5 border border-[#E4EAF1] shadow-soft-xs">
          <span className="text-xs font-semibold text-[#667085] uppercase tracking-wider">
            Staff Audited
          </span>
          <h4 className="text-3xl font-extrabold text-[#172033] font-mono mt-1">
            {kpiStats.count}
          </h4>
          <span className="text-xs text-[#3D78C5] font-medium block mt-1">
            {kpiStats.totalWorkDays} elapsed working days in {selectedMonthName}
          </span>
        </div>

        <div className="bg-white rounded-2xl p-5 border border-[#E4EAF1] shadow-soft-xs">
          <span className="text-xs font-semibold text-[#667085] uppercase tracking-wider">
            Team Attendance Rate
          </span>
          <h4 className="text-3xl font-extrabold text-[#123B66] font-mono mt-1">
            {kpiStats.avgRate}%
          </h4>
          <span className="text-xs text-emerald-600 font-semibold block mt-1 flex items-center gap-1">
            <CheckCircle2 className="w-3.5 h-3.5" /> Verified from real punches
          </span>
        </div>

        <div className="bg-white rounded-2xl p-5 border border-[#E4EAF1] shadow-soft-xs">
          <span className="text-xs font-semibold text-[#667085] uppercase tracking-wider">
            Avg Hours / Employee
          </span>
          <h4 className="text-3xl font-extrabold text-[#3D78C5] font-mono mt-1">
            {kpiStats.avgHoursText}
          </h4>
          <span className="text-xs text-[#667085] font-medium block mt-1 flex items-center gap-1">
            <Clock className="w-3.5 h-3.5" /> {activePeriodShiftLabel}
          </span>
        </div>

        <div className="bg-white rounded-2xl p-5 border border-[#E4EAF1] shadow-soft-xs">
          <span className="text-xs font-semibold text-[#667085] uppercase tracking-wider">
            Half-Day / Late & LOP
          </span>
          <h4 className="text-3xl font-extrabold text-amber-600 font-mono mt-1">
            {kpiStats.totalHalfAndLate}
          </h4>
          <span className="text-xs text-rose-600 font-medium block mt-1">
            Total LOP Days: {kpiStats.totalLop}
          </span>
        </div>
      </div>

      {/* Report Data Preview Table */}
      <div className="bg-white rounded-3xl border border-[#E4EAF1] shadow-soft-xs overflow-hidden">
        <div className="p-6 border-b border-[#E4EAF1] flex items-center justify-between gap-2">
          <div>
            <h3 className="font-bold text-[#172033] text-base sm:text-lg">
              {reportType} — {selectedMonthName} {selectedYear}
            </h3>
            <p className="text-xs text-[#667085] mt-0.5">
              Showing {filteredSummaries.length} verified employee summary row(s)
            </p>
          </div>
          <span className="text-xs font-mono text-[#667085]">IST Verified Dataset</span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-[#F8FAFC] border-b border-[#E4EAF1] text-[11px] font-bold uppercase tracking-wider text-[#667085]">
                <th className="py-3.5 px-6">Employee ID</th>
                <th className="py-3.5 px-6">Employee Name</th>
                <th className="py-3.5 px-6">Department</th>
                <th className="py-3.5 px-6 text-center">Present</th>
                <th className="py-3.5 px-6 text-center">Half Day</th>
                <th className="py-3.5 px-6 text-center">Absent (LOP)</th>
                <th className="py-3.5 px-6 text-center">Paid Leave</th>
                <th className="py-3.5 px-6 text-center">Logged Hours</th>
                <th className="py-3.5 px-6 text-center">Rate</th>
                <th className="py-3.5 px-6 text-center">Payable Days</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E4EAF1]/70 text-sm">
              {paginatedSummaries.length === 0 ? (
                <tr>
                  <td colSpan={10} className="py-12 px-6 text-center text-[#667085] text-xs">
                    <AlertCircle className="w-6 h-6 mx-auto mb-2 text-[#94A3B8]" />
                    <p className="font-bold text-[#172033]">No attendance records match the current filters</p>
                    <p className="mt-1">
                      {scopedEmployees.length === 0
                        ? 'No employees are currently assigned under your scope.'
                        : 'Try changing the report category, month, or condition filter.'}
                    </p>
                  </td>
                </tr>
              ) : (
                paginatedSummaries.map((s) => (
                  <tr key={s.employeeId} className="hover:bg-[#F8FAFC] transition-colors">
                    <td className="py-3.5 px-6 font-mono font-bold text-[#3D78C5] text-xs">
                      {s.employeeId}
                    </td>
                    <td className="py-3.5 px-6 font-bold text-[#172033]">{s.employeeName}</td>
                    <td className="py-3.5 px-6 text-[#667085] text-xs">{s.department}</td>
                    <td className="py-3.5 px-6 text-center font-mono text-xs font-bold text-emerald-700">
                      {s.daysPresent} / {s.totalWorkingDays}
                      {s.workedOffDays > 0 && (
                        <span className="block text-[10px] text-indigo-700 font-bold mt-0.5">
                          +{s.workedOffDays} Off/Hol
                        </span>
                      )}
                    </td>
                    <td className="py-3.5 px-6 text-center font-mono text-xs text-orange-600 font-bold">
                      {s.halfDays}
                    </td>
                    <td className="py-3.5 px-6 text-center font-mono text-xs text-rose-600 font-bold">
                      {s.lossOfPayDays}
                    </td>
                    <td className="py-3.5 px-6 text-center font-mono text-xs text-[#123B66] font-bold">
                      {s.approvedPaidLeaveDays}
                    </td>
                    <td className="py-3.5 px-6 text-center font-mono font-semibold text-xs text-[#172033]">
                      {s.totalWorkingHours}
                    </td>
                    <td className="py-3.5 px-6 text-center font-mono font-bold text-xs text-[#3D78C5]">
                      {s.attendancePercentage}%
                    </td>
                    <td className="py-3.5 px-6 text-center">
                      <span className="px-2.5 py-0.5 rounded-full text-xs font-extrabold bg-emerald-50 text-emerald-700 border border-emerald-200">
                        {s.totalPayableDays} Days
                      </span>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        {totalUiPages > 1 && (
          <div className="px-6 py-3.5 border-t border-[#E4EAF1] flex items-center justify-between text-xs text-[#667085]">
            <span>
              Page {safeUiPage} of {totalUiPages} ({filteredSummaries.length} total employees — exports include all rows)
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={safeUiPage <= 1}
                onClick={() => setUiPage((p) => Math.max(1, p - 1))}
                className="px-3 py-1.5 rounded-lg border border-[#E4EAF1] font-semibold disabled:opacity-40"
              >
                Previous
              </button>
              <button
                type="button"
                disabled={safeUiPage >= totalUiPages}
                onClick={() => setUiPage((p) => Math.min(totalUiPages, p + 1))}
                className="px-3 py-1.5 rounded-lg border border-[#E4EAF1] font-semibold disabled:opacity-40"
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>
      </>
      )}
    </div>
  );
};
