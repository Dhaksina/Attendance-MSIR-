import React, { useMemo, useState } from 'react';
import { BarChart3, Info } from 'lucide-react';
import { useAttendance } from '../../context/AttendanceContext';
import { useAuth } from '../../context/AuthContext';
import {
  formatIsoDate,
  getIstCurrentWeekDates,
  getWeekdayFromIso,
  isWeekendIso,
  normalizeToIsoDateString,
} from '../../utils/dateUtils';
import { COMPANY_HOLIDAYS_2026 } from '../../utils/monthlyAttendanceReport';

interface WeeklyChartDay {
  day: string;
  date: string;
  hours: number;
  status: string;
}

const SHORT_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatShortRangeLabel(dates: string[]): string {
  if (dates.length === 0) return 'Current Week (IST)';
  const first = dates[0];
  const last = dates[dates.length - 1];
  const [, fm, fd] = first.split('-');
  const [, lm, ld] = last.split('-');
  const mLabel = MONTH_SHORT[Number(lm) - 1] || lm;
  const fmLabel = MONTH_SHORT[Number(fm) - 1] || fm;
  return fm === lm ? `${fd} - ${ld} ${mLabel}` : `${fd} ${fmLabel} - ${ld} ${mLabel}`;
}

export const WeeklyAttendanceChart: React.FC = () => {
  const { attendanceHistory, leaveRequests } = useAttendance();
  const { user } = useAuth();
  const [hoveredDay, setHoveredDay] = useState<WeeklyChartDay | null>(null);

  const weekData = useMemo<WeeklyChartDay[]>(() => {
    const dates = getIstCurrentWeekDates();
    const empIdLower = (user?.employeeId || '').trim().toLowerCase();
    const holidaySet = new Set(COMPANY_HOLIDAYS_2026.map((h) => h.date));

    return dates.map((iso) => {
      const dow = getWeekdayFromIso(iso);
      const dayLabel = SHORT_DAYS[dow] || 'Day';
      const rec = attendanceHistory.find(
        (r) =>
          normalizeToIsoDateString(r.date) === iso &&
          (!empIdLower || (r.employeeId && r.employeeId.trim().toLowerCase() === empIdLower))
      );
      if (rec) {
        const hours = Number(((rec.workingMinutes || 0) / 60).toFixed(1));
        return { day: dayLabel, date: iso, hours, status: rec.status };
      }
      if (holidaySet.has(iso)) {
        return { day: dayLabel, date: iso, hours: 0, status: 'Holiday' };
      }
      if (isWeekendIso(iso)) {
        return { day: dayLabel, date: iso, hours: 0, status: 'Weekend' };
      }
      const approvedLeave = leaveRequests.find(
        (l) =>
          l.status === 'Approved' &&
          l.category !== 'Permission' &&
          (!empIdLower || (l.employeeId && l.employeeId.trim().toLowerCase() === empIdLower)) &&
          normalizeToIsoDateString(l.fromDate) <= iso &&
          iso <= (normalizeToIsoDateString(l.toDate) || normalizeToIsoDateString(l.fromDate))
      );
      if (approvedLeave) {
        return { day: dayLabel, date: iso, hours: 0, status: 'Leave' };
      }
      return { day: dayLabel, date: iso, hours: 0, status: 'No Punch' };
    });
  }, [attendanceHistory, leaveRequests, user?.employeeId]);

  const maxHours = 10;
  const totalLoggedHours = weekData.reduce((sum, d) => sum + d.hours, 0);
  const punchedDays = weekData.filter((d) => d.hours > 0).length;
  const avgDailyHours = punchedDays > 0 ? totalLoggedHours / punchedDays : 0;
  const targetWeeklyHours = 42.5; // 5 working days x 8.5h (09:00 - 17:30)
  const targetPct = Math.min(100, Math.round((totalLoggedHours / targetWeeklyHours) * 100));
  const weekRangeLabel = formatShortRangeLabel(weekData.map((d) => d.date));

  const getBarColor = (status: string, isHovered: boolean) => {
    if (status === 'Weekend' || status === 'Holiday' || status === 'No Punch') return 'bg-[#E2E8F0]';
    if (status === 'Half Day Leave' || status === 'Half Day' || status === 'Late') {
      return isHovered ? 'bg-[#EA580C]' : 'bg-[#F97316]';
    }
    if (status === 'Leave') {
      return 'bg-[#F5C542]';
    }
    if (status === 'Absent') {
      return 'bg-red-400';
    }
    return isHovered ? 'bg-[#123B66]' : 'bg-[#3D78C5]';
  };

  // Suppress unused import warning on formatIsoDate cleanly if not needed
  void formatIsoDate;

  return (
    <div className="bg-white rounded-3xl p-6 sm:p-7 border border-[#E4EAF1] shadow-soft-xs flex flex-col justify-between">
      <div>
        <div className="flex items-center justify-between pb-4 border-b border-[#E4EAF1]/70">
          <div>
            <div className="flex items-center gap-2">
              <BarChart3 className="w-4 h-4 text-[#3D78C5]" />
              <h3 className="font-bold text-[#172033] text-base sm:text-lg">
                Weekly Work Hours
              </h3>
            </div>
            <p className="text-xs text-[#667085] mt-0.5">
              Average logged time:{' '}
              <span className="font-semibold text-[#172033]">{avgDailyHours.toFixed(1)} hrs/day</span>
            </p>
          </div>

          <span className="text-xs font-semibold text-[#3D78C5] bg-[#EAF2FB] px-3 py-1 rounded-full">
            {weekRangeLabel}
          </span>
        </div>

        <div className="h-52 flex items-end justify-between gap-2 sm:gap-4 mt-8 pt-4 relative">
          <div className="absolute inset-0 top-4 bottom-8 flex flex-col justify-between pointer-events-none">
            {[10, 7.5, 5, 2.5, 0].map((val) => (
              <div key={val} className="w-full flex items-center gap-2">
                <span className="text-[10px] font-mono text-[#667085] w-5 text-right">{val}h</span>
                <div className="flex-1 h-[1px] bg-[#E4EAF1]/60 border-t border-dashed border-[#CBD5E1]" />
              </div>
            ))}
          </div>

          <div className="relative z-10 w-full flex items-end justify-around gap-1.5 sm:gap-3 pl-6 h-full pb-8">
            {weekData.map((item) => {
              const heightPercent = (item.hours / maxHours) * 100;
              const isHovered = hoveredDay?.date === item.date;

              return (
                <div
                  key={item.date}
                  onMouseEnter={() => setHoveredDay(item)}
                  onMouseLeave={() => setHoveredDay(null)}
                  className="flex flex-col items-center justify-end h-full flex-1 group cursor-pointer"
                >
                  {isHovered && (
                    <div className="absolute -top-3 bg-[#172033] text-white text-[10px] font-bold px-2.5 py-1 rounded-lg shadow-md pointer-events-none whitespace-nowrap animate-fade-in">
                      {item.day} ({item.date}): {item.hours > 0 ? `${item.hours} hrs` : item.status}
                    </div>
                  )}

                  <div className="w-full max-w-[36px] flex flex-col justify-end h-full">
                    <div
                      style={{ height: `${Math.max(4, heightPercent)}%` }}
                      className={`w-full rounded-t-xl transition-all duration-300 shadow-soft-xs ${getBarColor(
                        item.status,
                        isHovered
                      )}`}
                    />
                  </div>

                  <span
                    className={`text-[11px] font-bold mt-2 transition-colors ${
                      isHovered ? 'text-[#123B66]' : 'text-[#667085]'
                    }`}
                  >
                    {item.day}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-4 mt-2 border-t border-[#E4EAF1]/70 text-xs">
        <div className="flex items-center gap-3 text-[#667085]">
          <span className="flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-sm bg-[#3D78C5]" />
            <span>Regular</span>
          </span>
          <span className="flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-sm bg-[#F97316]" />
            <span>Half Day / Late</span>
          </span>
          <span className="flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-sm bg-[#E2E8F0]" />
            <span>Off / Empty</span>
          </span>
        </div>

        <div className="flex items-center gap-1.5 text-[#172033]">
          <Info className="w-3.5 h-3.5 text-[#3D78C5]" />
          <span className="font-semibold text-xs text-[#667085]">Weekly Target:</span>
          <span className="font-bold font-mono text-xs text-[#123B66]">
            {totalLoggedHours.toFixed(1)}h / {targetWeeklyHours}h ({targetPct}%)
          </span>
        </div>
      </div>
    </div>
  );
};
