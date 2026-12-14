import React from 'react';
import {
  CalendarCheck,
  CalendarX,
  ClockAlert,
  Clock4,
  ArrowUpRight,
} from 'lucide-react';

interface AttendanceStatCardsProps {
  presentDays?: number;
  absentDays?: number;
  lateDays?: number;
  workingHours?: string;
  totalWorkingDays?: number;
  targetHours?: number;
}

interface StatCardItem {
  label: string;
  value: string;
  subLabel: string;
  trend: string;
  icon: React.ElementType;
  colorClass: string;
  bgClass: string;
  borderClass: string;
}

export const AttendanceStatCards: React.FC<AttendanceStatCardsProps> = ({
  presentDays = 0,
  absentDays = 0,
  lateDays = 0,
  workingHours = '0h 00m',
  totalWorkingDays = 0,
  targetHours,
}) => {
  const attendancePct =
    totalWorkingDays > 0 ? `${Math.round((presentDays / totalWorkingDays) * 100)}%` : '0%';
  const computedTargetHours =
    typeof targetHours === 'number' ? targetHours : Math.round(totalWorkingDays * 8.5);

  const cards: StatCardItem[] = [
    {
      label: 'Present Days',
      value: presentDays.toString(),
      subLabel:
        totalWorkingDays > 0
          ? `Out of ${totalWorkingDays} elapsed working days`
          : 'Current IST month punches',
      trend: `${attendancePct} attendance rate`,
      icon: CalendarCheck,
      colorClass: 'text-[#3D78C5]',
      bgClass: 'bg-[#EAF2FB]',
      borderClass: 'border-[#3D78C5]/20',
    },
    {
      label: 'Absent Days',
      value: absentDays.toString(),
      subLabel: 'Recorded absences (LOP)',
      trend: absentDays === 0 ? 'Zero unexcused absences' : `${absentDays} day(s) flagged`,
      icon: CalendarX,
      colorClass: 'text-red-500',
      bgClass: 'bg-red-50',
      borderClass: 'border-red-100',
    },
    {
      label: 'Late / Half Day',
      value: lateDays.toString(),
      subLabel: 'After 09:10 AM IST cutoff',
      trend: lateDays === 0 ? 'On-time punctuality' : `${lateDays} late check-in(s)`,
      icon: ClockAlert,
      colorClass: 'text-amber-500',
      bgClass: 'bg-amber-50',
      borderClass: 'border-amber-100',
    },
    {
      label: 'Working Hours',
      value: workingHours,
      subLabel:
        computedTargetHours > 0
          ? `Target ${computedTargetHours}h (8.5h/day)`
          : 'Actual logged shift duration',
      trend: 'Calculated from punches',
      icon: Clock4,
      colorClass: 'text-[#123B66]',
      bgClass: 'bg-[#F0F5FA]',
      borderClass: 'border-[#123B66]/10',
    },
  ];

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 sm:gap-5">
      {cards.map((card, idx) => {
        const Icon = card.icon;
        return (
          <div
            key={idx}
            className="bg-white rounded-3xl p-5 border border-[#E4EAF1] shadow-soft-xs hover:shadow-soft-md transition-all duration-200 flex flex-col justify-between group"
          >
            <div className="flex items-start justify-between">
              <div className="space-y-1">
                <span className="text-xs font-semibold text-[#667085] uppercase tracking-wider">
                  {card.label}
                </span>
                <h3 className="text-3xl sm:text-4xl font-extrabold text-[#172033] tracking-tight font-mono">
                  {card.value}
                </h3>
              </div>

              <div
                className={`w-11 h-11 rounded-2xl ${card.bgClass} ${card.colorClass} border ${card.borderClass} flex items-center justify-center transition-transform group-hover:scale-110`}
              >
                <Icon className="w-5 h-5" />
              </div>
            </div>

            <div className="mt-4 pt-3 border-t border-[#E4EAF1]/70 flex items-center justify-between text-xs">
              <span className="text-[#667085] font-medium truncate pr-2">{card.subLabel}</span>
              <span className="inline-flex items-center gap-0.5 text-[11px] font-bold text-[#3D78C5] whitespace-nowrap">
                {card.trend}
                <ArrowUpRight className="w-3 h-3" />
              </span>
            </div>
          </div>
        );
      })}
    </div>
  );
};
