import React, { useState, useMemo } from 'react';
import {
  Search,
  Filter,
  Download,
  Calendar,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  ChevronUp,
  Clock,
  MapPin,
  FileSpreadsheet,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  Plus,
  ExternalLink,
} from 'lucide-react';
import { useAttendance } from '../context/AttendanceContext';
import { useAuth } from '../context/AuthContext';
import { AttendanceStatus, DailyAttendanceRecord } from '../types';
import { RegularizationModal } from '../components/attendance/RegularizationModal';
import { getCompanyDateString, getIstDateString, normalizeToIsoDateString } from '../utils/dateUtils';
import { MONTH_NAMES, downloadFileBlob, formatMinutesToHoursText } from '../utils/monthlyAttendanceReport';
import { groupAttendanceHistoryForDisplay } from '../utils/employeeCalendarData';
import { resolveOvertimeControlState, selectLatestOvertimeRequestMap } from '../utils/attendanceShiftHelpers';
import { sanitizeCsvCell } from '../utils/xlsxBuilder';
import { ModalPortal, PageHeader } from '../components/ui';

export const AttendanceHistoryPage: React.FC = () => {
  const { user } = useAuth();
  const { attendanceHistory, overtimeRequests, submitOvertime, addNotification, attendanceCalendarPolicy } = useAttendance();
  const [isRegModalOpen, setIsRegModalOpen] = useState(false);
  const [otTargetRow, setOtTargetRow] = useState<{ date: string; shiftId?: string; minutes: number } | null>(null);
  const [otReason, setOtReason] = useState('');
  const [otSubmitting, setOtSubmitting] = useState(false);
  const [otError, setOtError] = useState<string | null>(null);

  // Filter states
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState('All');
  const [dateFilter, setDateFilter] = useState('All');

  // Pagination states
  const [currentPage, setCurrentPage] = useState(1);
  const [expandedShiftRows, setExpandedShiftRows] = useState<Record<string, boolean>>({});
  const itemsPerPage = 8;

  const toggleShiftDetails = (rowId: string) => {
    setExpandedShiftRows((prev) => ({ ...prev, [rowId]: !prev[rowId] }));
  };

  const empIdLower = (user?.employeeId || '').trim().toLowerCase();
  const myHistory = useMemo(
    () =>
      attendanceHistory.filter(
        (item) => !empIdLower || (item.employeeId && item.employeeId.trim().toLowerCase() === empIdLower)
      ),
    [attendanceHistory, empIdLower]
  );

  const groupedHistory = useMemo(
    () => groupAttendanceHistoryForDisplay(myHistory),
    [myHistory]
  );

  const monthOptions = useMemo(() => {
    const keys = new Set<string>();
    keys.add(getIstDateString().slice(0, 7));
    myHistory.forEach((item) => {
      const iso = normalizeToIsoDateString(item.date);
      if (iso.length >= 7) keys.add(iso.slice(0, 7));
    });
    return Array.from(keys)
      .sort()
      .reverse()
      .map((ym) => {
        const [yStr, mStr] = ym.split('-');
        const mLabel = MONTH_NAMES[Number(mStr) - 1] || mStr;
        return { value: ym, label: `${mLabel} ${yStr}` };
      });
  }, [myHistory]);

  const myOtByDateShift = useMemo(
    () => selectLatestOvertimeRequestMap(overtimeRequests, empIdLower),
    [overtimeRequests, empIdLower]
  );

  const handleOvertimeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!otTargetRow || otSubmitting) return;
    if (otReason.trim().length < 3) {
      setOtError('Please provide a reason (at least 3 characters).');
      return;
    }
    setOtSubmitting(true);
    setOtError(null);
    try {
      await submitOvertime({
        date: otTargetRow.date,
        shiftId: otTargetRow.shiftId,
        reason: otReason.trim(),
      });
      addNotification('Overtime Requested', `Submitted overtime request for ${otTargetRow.date}.`, 'system');
      setOtTargetRow(null);
      setOtReason('');
    } catch (err: any) {
      setOtError(err?.message || 'Unable to submit overtime request.');
    } finally {
      setOtSubmitting(false);
    }
  };

  const renderOvertimeControl = (row: DailyAttendanceRecord) => {
    const otReq = row.shiftId
      ? myOtByDateShift.get(`${row.date}__${row.shiftId}`)
      : myOtByDateShift.get(`${row.date}__`) || myOtByDateShift.get(row.date);
    const state = resolveOvertimeControlState(row, otReq);
    if (state.kind === 'none') return <span className="text-[#94A3B8]">—</span>;
    if (state.kind === 'rollup_deferred') {
      return <span className="text-[11px] font-medium text-[#64748B]">Per-shift below</span>;
    }
    if (state.kind === 'approved') {
      return (
        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
          Approved ({state.minutes}m)
        </span>
      );
    }
    if (state.kind === 'pending') {
      return (
        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-50 text-amber-700 border border-amber-200">
          Pending ({state.minutes}m)
        </span>
      );
    }
    if (state.kind === 'rejected') {
      return (
        <div className="space-y-0.5">
          <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-red-50 text-red-700 border border-red-200">
            Rejected ({state.minutes}m)
          </span>
          {state.remarks && (
            <div className="text-[10px] text-red-700 max-w-[180px] truncate" title={state.remarks}>
              {state.remarks}
            </div>
          )}
        </div>
      );
    }
    return (
      <button
        type="button"
        disabled={otSubmitting}
        onClick={() => {
          setOtError(null);
          setOtReason('');
          setOtTargetRow({ date: row.date, shiftId: row.shiftId, minutes: state.minutes });
        }}
        className="px-2.5 py-1 rounded-lg bg-[#EFF6FF] text-[#1D4ED8] hover:bg-[#DBEAFE] text-[11px] font-semibold disabled:opacity-60"
      >
        Request OT ({state.minutes}m)
      </button>
    );
  };

  // Filtered dataset (search + status + selected month)
  const filteredData = useMemo(() => {
    return groupedHistory.filter((item) => {
      const normDate = normalizeToIsoDateString(item.date);
      const q = searchTerm.toLowerCase().trim();
      const matchSearch =
        !q ||
        item.date.includes(q) ||
        item.dayName.toLowerCase().includes(q) ||
        (item.note && item.note.toLowerCase().includes(q));

      const matchStatus = statusFilter === 'All' ? true : item.status === statusFilter;
      const matchDate = dateFilter === 'All' ? true : normDate.startsWith(dateFilter);

      return matchSearch && matchStatus && matchDate;
    });
  }, [groupedHistory, searchTerm, statusFilter, dateFilter]);

  // Paginated dataset
  const totalPages = Math.ceil(filteredData.length / itemsPerPage) || 1;
  const paginatedData = useMemo(() => {
    const start = (currentPage - 1) * itemsPerPage;
    return filteredData.slice(start, start + itemsPerPage);
  }, [filteredData, currentPage]);

  const handleExport = () => {
    if (filteredData.length === 0) {
      addNotification('Export Skipped', 'No attendance records match the selected filters.', 'system');
      return;
    }
    const headers = ['Employee ID', 'Date', 'Day', 'Check In', 'Check Out', 'Working Hours', 'Status', 'Location', 'Notes'];
    const lines = [headers.map(sanitizeCsvCell).join(',')];
    for (const row of filteredData) {
      lines.push(
        [
          row.employeeId || user?.employeeId || '-',
          row.date,
          row.dayName,
          row.checkIn || '-',
          row.checkOut || '-',
          row.workingHours || '-',
          row.status,
          row.location || '-',
          row.note || '-',
        ]
          .map(sanitizeCsvCell)
          .join(',')
      );
    }
    const csvContent = '\uFEFF' + lines.join('\r\n');
    const filename = `Attendance_History_${user?.employeeId || 'Staff'}_${getIstDateString()}.csv`;
    downloadFileBlob(csvContent, filename, 'text/csv;charset=utf-8;');
    addNotification(
      'Export Complete',
      `Downloaded ${filteredData.length} attendance record(s) to CSV.`,
      'system'
    );
  };

  const getStatusBadge = (status: AttendanceStatus) => {
    switch (status) {
      case 'Present':
        return (
          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
            <CheckCircle2 className="w-3.5 h-3.5" />
            Present
          </span>
        );
      case 'Late':
      case 'Half Day':
      case 'Half Day Leave':
        return (
          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold bg-orange-50 text-orange-700 border border-orange-200">
            <AlertTriangle className="w-3.5 h-3.5 text-orange-500" />
            {status}
          </span>
        );
      case 'Absent':
        return (
          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold bg-red-50 text-red-600 border border-red-200">
            <XCircle className="w-3.5 h-3.5" />
            Absent
          </span>
        );
      case 'Leave':
        return (
          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold bg-[#FEF9C3] text-yellow-800 border border-yellow-200">
            Leave
          </span>
        );
      case 'Holiday':
        return (
          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold bg-slate-100 text-slate-700 border border-slate-200">
            Holiday
          </span>
        );
      case 'Weekend':
        return (
          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold bg-[#EAF2FB] text-[#3D78C5] border border-blue-200">
            Weekend
          </span>
        );
      case 'Weekly Off – Pending Approval':
        return (
          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold bg-amber-100 text-amber-800 border border-amber-300">
            Weekly Off – Pending Approval
          </span>
        );
      case 'Weekly Off – Approved':
        return (
          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold bg-teal-50 text-teal-800 border border-teal-200">
            Weekly Off – Approved
          </span>
        );
      case 'Weekly Off – Rejected':
        return (
          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold bg-rose-50 text-rose-800 border border-rose-200">
            Weekly Off – Rejected
          </span>
        );
      default:
        return <span>{status}</span>;
    }
  };

  return (
    <div className="space-y-5 animate-fade-in pb-12">
      {/* Header with Title and Export Button */}
      <PageHeader
        title="Attendance History"
        subtitle="Complete audited logs with punch timestamps, daily working duration, and verified attendance statuses."
        actions={
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={() => setIsRegModalOpen(true)}
              className="min-h-[44px] px-4 py-2 rounded-[8px] font-semibold text-xs text-[#0F172A] bg-white hover:bg-[#F1F5F9] border border-[#CBD5E1] transition-colors inline-flex items-center justify-center gap-1.5"
            >
              <Plus className="w-4 h-4 text-[#0F2D52]" />
              <span>Apply Regularization</span>
            </button>

            <button
              type="button"
              onClick={handleExport}
              className="min-h-[44px] px-4 py-2 rounded-[8px] font-semibold text-xs text-white bg-[#0F2D52] hover:bg-[#163F73] transition-colors inline-flex items-center justify-center gap-2"
            >
              <Download className="w-4 h-4" />
              <span>Export History (CSV)</span>
            </button>
          </div>
        }
      />

      {/* Filter and Search Bar */}
      <div className="bg-white rounded-[12px] p-4 border border-[#E2E8F0] space-y-4">
        <div className="grid grid-cols-1 sm:grid-cols-12 gap-3">
          {/* Search */}
          <div className="sm:col-span-6 relative">
            <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-[#667085]" />
            <input
              type="text"
              placeholder="Search by date (e.g. 2026-11-14) or day name..."
              value={searchTerm}
              onChange={(e) => {
                setSearchTerm(e.target.value);
                setCurrentPage(1);
              }}
              className="w-full pl-10 pr-4 py-2.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm focus:outline-none focus:border-[#3D78C5] focus:bg-white transition-all"
            />
          </div>

          {/* Status Filter */}
          <div className="sm:col-span-3">
            <select
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value);
                setCurrentPage(1);
              }}
              className="w-full px-3 py-2.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium text-[#172033] focus:outline-none focus:border-[#3D78C5]"
            >
              <option value="All">All Statuses</option>
              <option value="Present">Present</option>
              <option value="Half Day Leave">Half Day Leave</option>
              <option value="Half Day">Half Day</option>
              <option value="Late">Late</option>
              <option value="Absent">Absent</option>
              <option value="Leave">Leave</option>
              <option value="Holiday">Holiday</option>
              <option value="Weekend">Weekend</option>
            </select>
          </div>

          {/* Month Range Filter */}
          <div className="sm:col-span-3">
            <select
              value={dateFilter}
              onChange={(e) => {
                setDateFilter(e.target.value);
                setCurrentPage(1);
              }}
              className="w-full px-3 py-2.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium text-[#172033] focus:outline-none focus:border-[#3D78C5]"
            >
              <option value="All">All Months</option>
              {monthOptions.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="flex items-center justify-between text-xs text-[#667085] pt-1">
          <span>
            Showing <span className="font-bold text-[#172033]">{filteredData.length}</span> recorded logs
          </span>
          {(searchTerm || statusFilter !== 'All' || dateFilter !== 'All') && (
            <button
              onClick={() => {
                setSearchTerm('');
                setStatusFilter('All');
                setDateFilter('All');
                setCurrentPage(1);
              }}
              className="text-[#3D78C5] font-semibold hover:underline"
            >
              Reset Filters
            </button>
          )}
        </div>
      </div>

      {/* Desktop Table View */}
      <div className="hidden md:block bg-white rounded-3xl border border-[#E4EAF1] shadow-soft-xs overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="bg-[#F8FAFC] border-b border-[#E4EAF1] text-xs font-bold text-[#667085] uppercase tracking-wider">
              <tr>
                <th className="py-4 px-6">Date</th>
                <th className="py-4 px-6">Day</th>
                <th className="py-4 px-6">Check In</th>
                <th className="py-4 px-6">Check Out</th>
                <th className="py-4 px-6">Working Hours</th>
                <th className="py-4 px-6">Status</th>
                <th className="py-4 px-6">Overtime</th>
                <th className="py-4 px-6">Notes / Location</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E4EAF1]/70">
              {paginatedData.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-12 text-center text-sm text-[#667085]">
                    No attendance records match the selected search criteria.
                  </td>
                </tr>
              ) : (
                paginatedData.map((row) => {
                  const isExpanded = Boolean(expandedShiftRows[row.id]);
                  const hasShifts = row.shiftDetails && row.shiftDetails.length > 0;
                  return (
                    <React.Fragment key={row.id}>
                      <tr className="hover:bg-[#F8FAFC] transition-colors group">
                        <td className="py-4 px-6 font-bold text-[#172033] whitespace-nowrap">
                          <div className="flex items-center gap-2">
                            <span>{row.date}</span>
                            {hasShifts && (
                              <button
                                type="button"
                                onClick={() => toggleShiftDetails(row.id)}
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-[#EFF6FF] text-[#1D4ED8] hover:bg-[#DBEAFE] border border-[#BFDBFE]"
                                aria-expanded={isExpanded}
                              >
                                <span>{row.shiftDetails.length} shifts</span>
                                {isExpanded ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                              </button>
                            )}
                          </div>
                        </td>
                        <td className="py-4 px-6 text-[#667085] whitespace-nowrap">
                          {row.dayName}
                        </td>
                        <td className="py-4 px-6 font-mono text-xs font-semibold text-[#172033] whitespace-nowrap">
                          {row.checkIn || '--:--'}
                        </td>
                        <td className="py-4 px-6 font-mono text-xs font-semibold text-[#172033] whitespace-nowrap">
                          {row.checkOut || '--:--'}
                        </td>
                        <td className="py-4 px-6 font-mono text-xs font-bold text-[#3D78C5] whitespace-nowrap">
                          {row.workingHours}
                        </td>
                        <td className="py-4 px-6 whitespace-nowrap">
                          {getStatusBadge(row.status)}
                        </td>
                        <td className="py-4 px-6 whitespace-nowrap text-xs">
                          {renderOvertimeControl(row)}
                        </td>
                        <td className="py-4 px-6 text-xs text-[#667085] max-w-xs">
                          {row.location ? (
                            <div className="flex items-center gap-1.5">
                              <MapPin className="w-3.5 h-3.5 text-[#3D78C5] flex-shrink-0" />
                              <span className="truncate max-w-[180px]" title={row.location}>
                                {row.location}
                              </span>
                              {row.mapsUrl && (
                                <a
                                  href={row.mapsUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="text-[#3D78C5] hover:text-[#123B66] p-0.5 rounded hover:bg-[#EAF2FB] transition-colors flex-shrink-0"
                                  title="View punch location on Google Maps"
                                >
                                  <ExternalLink className="w-3 h-3" />
                                </a>
                              )}
                            </div>
                          ) : (
                            <span>{row.note || 'Office HQ'}</span>
                          )}
                        </td>
                      </tr>
                      {hasShifts && isExpanded && (
                        <tr className="bg-[#F8FAFC]">
                          <td colSpan={8} className="px-6 py-3">
                            <div className="rounded-xl border border-[#E2E8F0] bg-white p-3 space-y-2">
                              <div className="text-[11px] font-bold uppercase tracking-wider text-[#64748B]">
                                Individual Shift Breakdown ({row.date})
                              </div>
                              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                                {row.shiftDetails.map((s, idx) => {
                                  const sHours =
                                    s.workingHours && s.workingHours !== '-'
                                      ? s.workingHours
                                      : Number(s.netWorkedMinutes ?? s.workingMinutes ?? 0) > 0
                                        ? formatMinutesToHoursText(Number(s.netWorkedMinutes ?? s.workingMinutes ?? 0))
                                        : '-';
                                  const sBreak = Number(s.deductedBreakMinutes ?? 0);
                                  return (
                                    <div
                                      key={s.id || `${row.id}_shift_${idx}`}
                                      className="rounded-lg border border-[#E4EAF1] bg-[#F8FAFC] px-3 py-2 text-xs space-y-1"
                                    >
                                      <div className="flex items-center justify-between gap-2">
                                        <span className="font-bold text-[#172033]">
                                          {s.shiftId || `Shift ${idx + 1}`}
                                        </span>
                                        <span className="text-[11px] font-semibold text-[#3D78C5] font-mono">
                                          {sHours}
                                        </span>
                                      </div>
                                      <div className="text-[11px] text-[#64748B] font-mono">
                                        {s.checkIn || '--:--'} – {s.checkOut || '--:--'}
                                        {sBreak > 0 ? ` · Break: ${sBreak}m` : ''}
                                      </div>
                                      <div className="pt-1">{renderOvertimeControl(s)}</div>
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Mobile Card View (Responsive per Requirement 10) */}
      <div className="md:hidden space-y-3">
        {paginatedData.map((row) => (
          <div
            key={row.id}
            className="bg-white p-5 rounded-2xl border border-[#E4EAF1] shadow-soft-xs space-y-3"
          >
            <div className="flex items-center justify-between">
              <div>
                <span className="text-sm font-extrabold text-[#172033]">{row.date}</span>
                {(() => {
                  const dayLabel =
                    row.dayName?.trim() ||
                    (() => {
                      const iso = normalizeToIsoDateString(row.date);
                      if (!iso) return '';
                      const d = new Date(`${iso}T00:00:00Z`);
                      return Number.isNaN(d.getTime())
                        ? ''
                        : ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getUTCDay()];
                    })();
                  return dayLabel ? (
                    <span className="text-xs text-[#667085] ml-2">({dayLabel})</span>
                  ) : null;
                })()}
              </div>
              {getStatusBadge(row.status)}
            </div>

            <div className="grid grid-cols-3 gap-2 p-3 bg-[#F8FAFC] rounded-xl border border-[#E4EAF1]/70 text-center">
              <div>
                <span className="text-[10px] text-[#667085] block uppercase">In</span>
                <span className="text-xs font-bold font-mono text-[#172033]">
                  {row.checkIn || '--:--'}
                </span>
              </div>
              <div>
                <span className="text-[10px] text-[#667085] block uppercase">Out</span>
                <span className="text-xs font-bold font-mono text-[#172033]">
                  {row.checkOut || '--:--'}
                </span>
              </div>
              <div>
                <span className="text-[10px] text-[#667085] block uppercase">Hours</span>
                <span className="text-xs font-bold font-mono text-[#3D78C5]">
                  {row.workingHours}
                </span>
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 rounded-xl bg-[#F8FAFC] px-3 py-2 border border-[#E4EAF1]/70 text-xs">
              <span className="font-semibold text-[#667085]">Overtime</span>
              <div>{renderOvertimeControl(row)}</div>
            </div>

            {(row.note || row.location) && (
              <div className="text-xs text-[#667085] flex items-center justify-between gap-1.5 pt-1">
                <span className="flex items-center gap-1.5 truncate">
                  <MapPin className="w-3.5 h-3.5 text-[#3D78C5] flex-shrink-0" />
                  <span className="truncate">{row.location || row.note}</span>
                </span>
                {row.mapsUrl && (
                  <a
                    href={row.mapsUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-bold text-[#3D78C5] hover:text-[#123B66] flex items-center gap-1 flex-shrink-0 text-[11px]"
                  >
                    <span>Map</span>
                    <ExternalLink className="w-2.5 h-2.5" />
                  </a>
                )}
              </div>
            )}

            {row.shiftDetails && row.shiftDetails.length > 0 && (
              <div className="pt-1 border-t border-[#E4EAF1]">
                <button
                  type="button"
                  onClick={() => toggleShiftDetails(row.id)}
                  className="inline-flex items-center gap-1 text-xs font-semibold text-[#1D4ED8] hover:underline"
                  aria-expanded={Boolean(expandedShiftRows[row.id])}
                >
                  <span>
                    {expandedShiftRows[row.id]
                      ? `Hide ${row.shiftDetails.length} shift details`
                      : `View ${row.shiftDetails.length} shift details`}
                  </span>
                  {expandedShiftRows[row.id] ? (
                    <ChevronUp className="w-3.5 h-3.5" />
                  ) : (
                    <ChevronDown className="w-3.5 h-3.5" />
                  )}
                </button>
                {expandedShiftRows[row.id] && (
                  <div className="mt-2 space-y-1.5">
                    {row.shiftDetails.map((s, idx) => {
                      const sHours =
                        s.workingHours && s.workingHours !== '-'
                          ? s.workingHours
                          : Number(s.netWorkedMinutes ?? s.workingMinutes ?? 0) > 0
                            ? formatMinutesToHoursText(Number(s.netWorkedMinutes ?? s.workingMinutes ?? 0))
                            : '-';
                      const sBreak = Number(s.deductedBreakMinutes ?? 0);
                      return (
                        <div
                          key={s.id || `${row.id}_mshift_${idx}`}
                          className="rounded-lg bg-[#F8FAFC] border border-[#E4EAF1] px-3 py-2 text-xs space-y-1.5"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div>
                              <div className="font-bold text-[#172033]">
                                {s.shiftId || `Shift ${idx + 1}`}
                              </div>
                              <div className="text-[11px] font-mono text-[#64748B]">
                                {s.checkIn || '--:--'} – {s.checkOut || '--:--'}
                                {sBreak > 0 ? ` · Break: ${sBreak}m` : ''}
                              </div>
                            </div>
                            <span className="font-mono font-bold text-[#3D78C5]">{sHours}</span>
                          </div>
                          <div>{renderOvertimeControl(s)}</div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        ))}
      </div>

      {/* Pagination Footer */}
      <div className="bg-white rounded-2xl p-4 border border-[#E4EAF1] shadow-soft-xs flex items-center justify-between">
        <p className="text-xs text-[#667085]">
          Page <span className="font-bold text-[#172033]">{currentPage}</span> of{' '}
          <span className="font-bold text-[#172033]">{totalPages}</span>
        </p>

        <div className="flex items-center gap-1.5">
          <button
            onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
            disabled={currentPage === 1}
            className="p-2 rounded-lg border border-[#E4EAF1] text-[#667085] hover:bg-[#F8FAFC] disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          >
            <ChevronLeft className="w-4 h-4" />
          </button>

          {Array.from({ length: totalPages }).map((_, i) => (
            <button
              key={i}
              onClick={() => setCurrentPage(i + 1)}
              className={`w-8 h-8 rounded-lg text-xs font-bold transition-colors ${
                currentPage === i + 1
                  ? 'bg-[#123B66] text-white shadow-soft-xs'
                  : 'text-[#667085] hover:bg-[#F8FAFC]'
              }`}
            >
              {i + 1}
            </button>
          ))}

          <button
            onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
            disabled={currentPage === totalPages}
            className="p-2 rounded-lg border border-[#E4EAF1] text-[#667085] hover:bg-[#F8FAFC] disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          >
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>
      </div>

      <RegularizationModal
        isOpen={isRegModalOpen}
        onClose={() => setIsRegModalOpen(false)}
        defaultDate={getCompanyDateString(attendanceCalendarPolicy?.timezone)}
      />

      {otTargetRow && (
        <ModalPortal>
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/45 p-4">
          <form
            onSubmit={handleOvertimeSubmit}
            className="w-full max-w-md rounded-2xl bg-white p-5 shadow-xl border border-slate-200 space-y-4"
          >
            <div>
              <h3 className="text-base font-bold text-slate-900">Request Overtime Approval</h3>
              <p className="text-xs text-slate-600 mt-1">
                Date: <span className="font-semibold">{otTargetRow.date}</span> · Eligible Overtime:{' '}
                <span className="font-semibold">{otTargetRow.minutes} minutes</span>
              </p>
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Reason <span className="text-red-600">*</span>
              </label>
              <textarea
                rows={3}
                value={otReason}
                onChange={(e) => setOtReason(e.target.value)}
                placeholder="Describe the work performed during overtime..."
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs text-slate-900 focus:border-[#123B66] focus:outline-none"
                required
              />
            </div>
            {otError && (
              <p className="text-xs font-medium text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
                {otError}
              </p>
            )}
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={otSubmitting}
                onClick={() => setOtTargetRow(null)}
                className="px-4 py-2 rounded-lg border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={otSubmitting}
                className="px-4 py-2 rounded-lg bg-[#0F2D52] text-white text-xs font-semibold hover:bg-[#163F73] disabled:opacity-60"
              >
                {otSubmitting ? 'Submitting...' : 'Submit Overtime'}
              </button>
            </div>
          </form>
        </div>
        </ModalPortal>
      )}
    </div>
  );
};
