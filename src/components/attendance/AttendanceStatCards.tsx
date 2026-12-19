import React from 'react';
import { CalendarCheck, CalendarX, Clock4, ClockAlert } from 'lucide-react';
import { StatCard } from '../ui';

interface AttendanceStatCardsProps {
  presentDays?: number;
  absentDays?: number;
  lateDays?: number;
  workingHours?: string;
  totalWorkingDays?: number;
  targetHours?: number;
  monthLabel?: string;
  graceCutoffLabel?: string;
}

export const AttendanceStatCards: React.FC<AttendanceStatCardsProps> = ({
  presentDays = 0,
  absentDays = 0,
  lateDays = 0,
  workingHours = '0h 00m',
  totalWorkingDays = 0,
  targetHours,
  monthLabel,
  graceCutoffLabel,
}) => {
  const attendancePct =
    totalWorkingDays > 0 ? `${Math.round((presentDays / totalWorkingDays) * 100)}%` : '0%';
  const computedTargetHours =
    typeof targetHours === 'number' ? targetHours : Math.round(totalWorkingDays * 8.5);

  return (
    <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
      <StatCard
        label="Present Days"
        value={presentDays}
        meta={
          totalWorkingDays > 0
            ? `${attendancePct} of ${totalWorkingDays} working days${monthLabel ? ` (${monthLabel})` : ''}`
            : monthLabel
            ? `${monthLabel} logged punches`
            : 'Current month punches'
        }
        icon={<CalendarCheck className="w-4 h-4" />}
        tone="success"
      />
      <StatCard
        label="Absent Days"
        value={absentDays}
        meta={absentDays === 0 ? 'No unexcused absences' : `${absentDays} day(s) recorded`}
        icon={<CalendarX className="w-4 h-4" />}
        tone={absentDays > 0 ? 'danger' : 'neutral'}
      />
      <StatCard
        label="Late / Half Day"
        value={lateDays}
        meta={
          graceCutoffLabel
            ? `After ${graceCutoffLabel} cutoff`
            : lateDays === 0
            ? 'On-time punctuality'
            : `${lateDays} late or half-day`
        }
        icon={<ClockAlert className="w-4 h-4" />}
        tone={lateDays > 0 ? 'warning' : 'neutral'}
      />
      <StatCard
        label="Working Hours"
        value={workingHours}
        meta={
          computedTargetHours > 0
            ? `Target ${computedTargetHours}h logged`
            : 'Calculated from punches'
        }
        icon={<Clock4 className="w-4 h-4" />}
        tone="info"
      />
    </div>
  );
};
