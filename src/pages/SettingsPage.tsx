import React, { useEffect, useState } from 'react';
import {
  User,
  Clock,
  Bell,
  Shield,
  Palette,
  CheckCircle2,
  Lock,
  Smartphone,
  MapPin,
  Save,
  Globe,
  Database,
  Server,
  Cloud,
  AlertCircle,
  RefreshCw,
  Receipt,
  Sparkles,
  HardDrive,
  CreditCard,
  CalendarRange,
} from 'lucide-react';
import { CompanyBillingPage } from './CompanyBillingPage';
import { LeavePolicySettingsPanel } from '../components/settings/LeavePolicySettingsPanel';
import { AttendancePolicyV2Editor } from '../components/settings/AttendancePolicyV2Editor';
import { SETTINGS_TAB_EVENT, SettingsTabTarget } from '../config/navigation';
import { useAuth } from '../context/AuthContext';
import { useAttendance } from '../context/AttendanceContext';
import { useClaims } from '../context/ClaimsContext';
import { dbService } from '../services/dbService';
import {
  ApiHttpError,
  CompanyStorageStatusResponse,
  fetchAbsenceProcessingRunsApi,
  fetchCompanyStorageStatusApi,
  getAttendancePolicyApi,
  reconcileCompanyStorageApi,
  requestAdditionalStorageApi,
  saveAttendancePolicyApi,
  triggerAbsenceProcessingApi,
} from '../services/authApi';
import { formatStorageBytes, getStorageWarningMeta } from '../utils/storageFormat';
import type {
  AttendancePolicyPointerDoc,
  AttendancePolicyVersionConfig,
  CompanyHolidayConfig,
} from '../types';
import { DEFAULT_COMPANY_HOLIDAYS } from '../utils/monthlyAttendanceReport';
import { DEFAULT_WEEKLY_OFF_DAYS } from '../utils/dateUtils';
import {
  AttendancePolicyDraft,
  buildPublishPayloadFromDraft,
  getCompanyTodayIso,
  hydratePolicyDraftFromVersionOrLegacy,
} from '../utils/attendancePolicyV2';

export const SettingsPage: React.FC = () => {
  const { user, role, companyId: authCompanyId, changeOwnPassword } = useAuth();
  const { addNotification, employees, leaveRequests, attendanceHistory, regularizationRequests, refreshAttendanceSettings } = useAttendance();
  const { companyId, entitlement, claimsEnabled } = useClaims();

  const [activeTab, setActiveTab] = useState<'profile' | 'attendance' | 'leave-policy' | 'notifications' | 'security' | 'appearance' | 'database' | 'package' | 'storage' | 'billing'>(() => {
    try {
      const saved = typeof window !== 'undefined' ? sessionStorage.getItem('aten_settings_tab') : null;
      if (saved === 'storage' || saved === 'billing' || saved === 'leave-policy') {
        return saved;
      }
    } catch {}
    return 'profile';
  });

  useEffect(() => {
    try {
      const saved = typeof window !== 'undefined' ? sessionStorage.getItem('aten_settings_tab') : null;
      if (saved === 'storage' || saved === 'billing' || saved === 'profile' || saved === 'leave-policy') {
        sessionStorage.removeItem('aten_settings_tab');
        setActiveTab(saved);
      }
    } catch {}
    const onTab = (e: Event) => {
      const next = (e as CustomEvent<SettingsTabTarget>).detail;
      if (next === 'storage' || next === 'billing' || next === 'profile' || next === 'leave-policy') {
        setActiveTab(next);
      }
    };
    window.addEventListener(SETTINGS_TAB_EVENT, onTab);
    return () => window.removeEventListener(SETTINGS_TAB_EVENT, onTab);
  }, []);
  const [storageStatus, setStorageStatus] = useState<CompanyStorageStatusResponse | null>(null);
  const [storageLoading, setStorageLoading] = useState(false);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [storageSuccess, setStorageSuccess] = useState<string | null>(null);
  const [reqQuotaVal, setReqQuotaVal] = useState('');
  const [reqQuotaUnit, setReqQuotaUnit] = useState<'MB' | 'GB'>('GB');
  const [reqReason, setReqReason] = useState('');
  const [reqSubmitting, setReqSubmitting] = useState(false);
  const [reconcilingStorage, setReconcilingStorage] = useState(false);

  const loadStorageStatus = React.useCallback(async () => {
    if (role !== 'admin') return;
    setStorageLoading(true);
    setStorageError(null);
    try {
      const res = await fetchCompanyStorageStatusApi();
      setStorageStatus(res);
    } catch (err: any) {
      setStorageError(err?.message || 'Unable to load storage usage.');
    } finally {
      setStorageLoading(false);
    }
  }, [role]);

  useEffect(() => {
    if (activeTab === 'storage' && role === 'admin') {
      void loadStorageStatus();
    }
  }, [activeTab, role, loadStorageStatus]);

  const handleStorageReconcile = async () => {
    setReconcilingStorage(true);
    setStorageError(null);
    setStorageSuccess(null);
    try {
      await reconcileCompanyStorageApi();
      await loadStorageStatus();
      setStorageSuccess('Storage usage reconciled against Firebase Storage files.');
    } catch (err: any) {
      setStorageError(err?.message || 'Failed to reconcile storage.');
    } finally {
      setReconcilingStorage(false);
    }
  };

  const handleSubmitStorageRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    setStorageError(null);
    setStorageSuccess(null);
    const num = Number(reqQuotaVal);
    if (!Number.isFinite(num) || num <= 0) {
      setStorageError('Enter a valid positive storage quota.');
      return;
    }
    const requestedQuotaBytes = Math.round(num * (reqQuotaUnit === 'GB' ? 1024 * 1024 * 1024 : 1024 * 1024));
    if (reqReason.trim().length < 5) {
      setStorageError('Please enter a reason (at least 5 characters).');
      return;
    }
    setReqSubmitting(true);
    try {
      await requestAdditionalStorageApi({
        requestedQuotaBytes,
        reason: reqReason.trim(),
      });
      setReqQuotaVal('');
      setReqReason('');
      setStorageSuccess('Storage increase request submitted to Platform Super Admin.');
      await loadStorageStatus();
    } catch (err: any) {
      setStorageError(err?.message || 'Unable to submit storage request.');
    } finally {
      setReqSubmitting(false);
    }
  };
  const [testResult, setTestResult] = useState<{ running: boolean; success?: boolean; message?: string } | null>(null);
  const [currentPwd, setCurrentPwd] = useState('');
  const [newPwd, setNewPwd] = useState('');
  const [pwdStatus, setPwdStatus] = useState<{ error?: string; success?: string; busy?: boolean } | null>(null);

  const dbStatus = dbService.getStatus();

  const handleTestDb = async () => {
    setTestResult({ running: true });
    try {
      const res = await dbService.testConnection(
        authCompanyId && user?.employeeId
          ? { companyId: authCompanyId, role, employeeId: user.employeeId }
          : undefined
      );
      setTestResult({ running: false, success: res.success, message: res.message });
    } catch (err: any) {
      setTestResult({ running: false, success: false, message: err?.message || 'Connection test failed.' });
    }
  };

  const handlePasswordUpdate = async () => {
    setPwdStatus({ busy: true });
    try {
      await changeOwnPassword(currentPwd, newPwd);
      setCurrentPwd('');
      setNewPwd('');
      setPwdStatus({ success: 'Password updated securely via Firebase Auth.' });
      addNotification('Password Updated', 'Your account password was changed.', 'system');
    } catch (err: any) {
      setPwdStatus({ error: err?.message || 'Unable to update password.' });
    }
  };

  // Form states (company attendance policy loaded from companies/{companyId}/settings/attendance)
  const [gracePeriod, setGracePeriod] = useState('10');
  const [absenceProcessingDelay, setAbsenceProcessingDelay] = useState('30');
  const [attendanceGoLiveDate, setAttendanceGoLiveDate] = useState('');
  const [attendanceCycleStartDay, setAttendanceCycleStartDay] = useState('1');
  const [companyTimezone, setCompanyTimezone] = useState('Asia/Kolkata');
  const [effectiveFrom, setEffectiveFrom] = useState(() =>
    new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
  );
  const [confirmRetroactive, setConfirmRetroactive] = useState(false);
  const [changeReason, setChangeReason] = useState('');
  const [policyVersions, setPolicyVersions] = useState<
    Array<{
      versionId: string;
      effectiveFrom: string;
      shiftStart: string;
      shiftEnd: string;
      attendanceCycleStartDay?: number;
      timezone?: string;
      attendanceGoLiveDate?: string | null;
      isRetroactive?: boolean;
      changeReason?: string;
    }>
  >([]);
  const [absenceRuns, setAbsenceRuns] = useState<Array<Record<string, any>>>([]);
  const [absenceRunBusy, setAbsenceRunBusy] = useState(false);
  const [absenceRunDate, setAbsenceRunDate] = useState('');
  const [absenceRunError, setAbsenceRunError] = useState<string | null>(null);
  const [geofenceRadius, setGeofenceRadius] = useState('2000');
  const [autoCheckout, setAutoCheckout] = useState(true);
  const [weeklyOffDays, setWeeklyOffDays] = useState<number[]>(DEFAULT_WEEKLY_OFF_DAYS);
  const [holidays, setHolidays] = useState<CompanyHolidayConfig[]>([]);
  const [newHolidayDate, setNewHolidayDate] = useState('');
  const [newHolidayName, setNewHolidayName] = useState('');
  const [newHolidayType, setNewHolidayType] = useState<'National' | 'Regional' | 'Company'>('Company');
  const [soundAlerts, setSoundAlerts] = useState(true);
  const [emailDigest, setEmailDigest] = useState(true);
  const [shiftStart, setShiftStart] = useState('09:00');
  const [shiftEnd, setShiftEnd] = useState('17:30');
  const [timeFormat, setTimeFormat] = useState('12h');
  const [settingsLoading, setSettingsLoading] = useState(false);
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [settingsFeedback, setSettingsFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [v2Pointer, setV2Pointer] = useState<AttendancePolicyPointerDoc | null>(null);
  const [v2EffectiveVersion, setV2EffectiveVersion] = useState<AttendancePolicyVersionConfig | null>(null);
  const [v2ScheduledVersions, setV2ScheduledVersions] = useState<AttendancePolicyVersionConfig[]>([]);
  const [v2Versions, setV2Versions] = useState<AttendancePolicyVersionConfig[]>([]);
  const [v2LoadError, setV2LoadError] = useState<string | null>(null);
  const [v2ConflictError, setV2ConflictError] = useState<string | null>(null);
  const [v2ConflictCode, setV2ConflictCode] = useState<string | null>(null);
  const [v2Draft, setV2Draft] = useState<AttendancePolicyDraft>(() =>
    hydratePolicyDraftFromVersionOrLegacy(null, {})
  );

  const effectiveCompanyId = authCompanyId || companyId;

  const loadAttendancePolicyData = async (isCancelled?: () => boolean) => {
    if (!effectiveCompanyId) return;
    setSettingsLoading(true);
    try {
      const [merged, legacyLoaded] = await Promise.all([
        dbService.loadMergedAttendancePolicy(effectiveCompanyId),
        dbService.getAttendanceSettings(effectiveCompanyId),
      ]);
      if (isCancelled?.()) return;

      let v2Res: Awaited<ReturnType<typeof getAttendancePolicyApi>> | null = null;
      if (role === 'admin') {
        try {
          v2Res = await getAttendancePolicyApi();
          if (!isCancelled?.()) setV2LoadError(null);
        } catch (v2Err: any) {
          if (!isCancelled?.()) {
            setV2LoadError(
              v2Err?.message || 'Unable to load v2.1 attendance policy. Existing state preserved.'
            );
          }
          return;
        }
      }

      const legacyHydration = {
        shiftStart: merged.shiftStart || '09:00',
        shiftEnd: merged.shiftEnd || '17:30',
        gracePeriodMinutes: merged.gracePeriodMinutes ?? 10,
        absenceProcessingDelayMinutes: merged.absenceProcessingDelayMinutes ?? 30,
        attendanceGoLiveDate: merged.attendanceGoLiveDate || null,
        attendanceCycleStartDay: merged.attendanceCycleStartDay ?? 1,
        timezone: merged.timezone || 'Asia/Kolkata',
        geofenceRadiusMeters: legacyLoaded?.geofenceRadiusMeters ?? 250,
        officeLatitude: (legacyLoaded as any)?.officeLatitude ?? null,
        officeLongitude: (legacyLoaded as any)?.officeLongitude ?? null,
        officeAddress: (legacyLoaded as any)?.officeAddress ?? null,
        maxGpsAccuracyMeters: (legacyLoaded as any)?.maxGpsAccuracyMeters,
        enforceOfficeGeofence: (legacyLoaded as any)?.enforceOfficeGeofence,
        allowRestrictedFieldWork: (legacyLoaded as any)?.allowRestrictedFieldWork,
        autoCheckout: legacyLoaded?.autoCheckout ?? true,
        weeklyOffDays: merged.weeklyOffDays ?? DEFAULT_WEEKLY_OFF_DAYS,
        holidays: merged.holidays ?? [],
      };

      const activeV2 = v2Res?.activeVersion || v2Res?.effectiveVersion || null;
      const hydrated = hydratePolicyDraftFromVersionOrLegacy(activeV2, legacyHydration);
      setV2Draft(hydrated);
      setV2Pointer(v2Res?.pointer || null);
      setV2EffectiveVersion(v2Res?.effectiveVersion || null);
      setV2ScheduledVersions(Array.isArray(v2Res?.scheduledFutureVersions) ? v2Res.scheduledFutureVersions : []);
      setV2Versions(Array.isArray(v2Res?.versions) ? v2Res.versions : []);
      setV2ConflictError(null);
      setV2ConflictCode(null);

      setShiftStart(hydrated.shifts[0]?.startTime || legacyHydration.shiftStart);
      setShiftEnd(hydrated.shifts[0]?.endTime || legacyHydration.shiftEnd);
      setGracePeriod(String(hydrated.shifts[0]?.gracePeriodMinutes ?? legacyHydration.gracePeriodMinutes));
      setAbsenceProcessingDelay(String(hydrated.absenceProcessingDelayMinutes));
      setAttendanceGoLiveDate(hydrated.attendanceGoLiveDate || '');
      setAttendanceCycleStartDay(String(hydrated.attendanceCycleStartDay));
      setCompanyTimezone(hydrated.timezone);
      setPolicyVersions(Array.isArray(merged.policyVersions) ? merged.policyVersions : []);
      setGeofenceRadius(String(hydrated.geofencePolicy.geofenceRadiusMeters));
      setAutoCheckout(hydrated.autoCheckout);
      setWeeklyOffDays(hydrated.weeklyOffDays);
      setHolidays(hydrated.holidays);
    } catch (err) {
      if (!isCancelled?.()) {
        console.warn('Unable to load company attendance settings:', err);
      }
    } finally {
      if (!isCancelled?.()) setSettingsLoading(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    void loadAttendancePolicyData(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [effectiveCompanyId, role]);

  useEffect(() => {
    if (role !== 'admin' || !effectiveCompanyId) return;
    let cancelled = false;
    fetchAbsenceProcessingRunsApi()
      .then((res) => {
        if (!cancelled && Array.isArray(res.runs)) {
          setAbsenceRuns(res.runs);
        }
      })
      .catch((err: any) => {
        if (!cancelled) {
          console.warn('Absence processing runs load failed:', err?.status || 'unknown');
          setAbsenceRunError(err?.message || 'Unable to load absence processing history. Please refresh to retry.');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [effectiveCompanyId, role]);

  const absenceRunInFlightRef = React.useRef(false);

  const handleRunAbsenceProcessing = async (
    overrideDate?: string,
    options?: { retryFailedOnly?: boolean; action?: 'process_absences' | 'retry_failed' }
  ) => {
    if (absenceRunInFlightRef.current || absenceRunBusy) return;
    absenceRunInFlightRef.current = true;
    setAbsenceRunError(null);
    setAbsenceRunBusy(true);
    try {
      const effectiveDate = (overrideDate !== undefined ? overrideDate : absenceRunDate).trim() || undefined;
      const res = await triggerAbsenceProcessingApi(effectiveDate, options);
      const runsRes = await fetchAbsenceProcessingRunsApi().catch((refreshErr: any) => {
        console.warn('Absence runs refresh failed:', refreshErr?.status || 'unknown');
        return { runs: [] };
      });
      if (Array.isArray(runsRes.runs) && runsRes.runs.length > 0) {
        setAbsenceRuns(runsRes.runs);
      } else if (res.result) {
        setAbsenceRuns((prev) => [res.result, ...prev].slice(0, 20));
      }
      setSettingsFeedback({
        type: 'success',
        message: `Absence processing (${res.result.targetDate}): ${res.result.status} — Marked Absent: ${res.result.markedAbsentCount}, Excluded: ${res.result.excludedCount}, Failed: ${res.result.failedCount}.`,
      });
    } catch (err: any) {
      setAbsenceRunError(err?.message || 'Unable to run absence processing. Please retry.');
    } finally {
      absenceRunInFlightRef.current = false;
      setAbsenceRunBusy(false);
    }
  };

  const handlePublishV2Policy = async () => {
    setSettingsFeedback(null);
    setV2ConflictError(null);
    setV2ConflictCode(null);
    if (role !== 'admin') {
      setSettingsFeedback({
        type: 'error',
        message: 'Only Company Admins can update company-wide attendance policies.',
      });
      return;
    }
    if (v2LoadError) {
      setSettingsFeedback({
        type: 'error',
        message: 'Cannot publish while attendance policy failed to load. Click Retry Load first.',
      });
      return;
    }
    if (weeklyOffDays.length === 0) {
      setSettingsFeedback({
        type: 'error',
        message: 'Select at least one configured weekly off day.',
      });
      return;
    }
    for (const s of v2Draft.shifts) {
      if (
        s.workingHourThresholds.enabled &&
        s.workingHourThresholds.halfDayMinMinutes > s.workingHourThresholds.fullDayMinMinutes
      ) {
        setSettingsFeedback({
          type: 'error',
          message: `Shift "${s.name || s.shiftId}": Half-day threshold cannot exceed full-day threshold.`,
        });
        return;
      }
    }
    if (
      v2Draft.dayWorkingHourThresholds.enabled &&
      v2Draft.dayWorkingHourThresholds.halfDayMinMinutes >
        v2Draft.dayWorkingHourThresholds.fullDayMinMinutes
    ) {
      setSettingsFeedback({
        type: 'error',
        message: 'Day-level half-day threshold cannot exceed full-day threshold.',
      });
      return;
    }
    if (v2Draft.changeReason.trim().length < 5) {
      setSettingsFeedback({
        type: 'error',
        message: 'Please enter a policy change reason of at least 5 characters.',
      });
      return;
    }
    const companyTodayStr = getCompanyTodayIso(v2Draft.timezone);
    const effDate = v2Draft.effectiveFrom.trim() || companyTodayStr;
    if (effDate < companyTodayStr && !v2Draft.confirmRetroactive) {
      setSettingsFeedback({
        type: 'error',
        message: 'Retroactive policy changes require checking the retroactive confirmation box.',
      });
      return;
    }
    setSettingsSaving(true);
    try {
      const payload = buildPublishPayloadFromDraft(
        { ...v2Draft, weeklyOffDays, holidays },
        v2Pointer ? v2Pointer.activeVersionId : null
      );
      const res = await saveAttendancePolicyApi(payload);
      await loadAttendancePolicyData();
      await refreshAttendanceSettings();
      setSettingsFeedback({
        type: 'success',
        message: `Published immutable policy version ${res.version.versionId} (effective ${res.version.effectiveFrom}).`,
      });
      addNotification(
        'Attendance Policy Published',
        `Version ${res.version.versionId} published (effective ${res.version.effectiveFrom}).`,
        'system'
      );
    } catch (err: any) {
      const apiErr = err as ApiHttpError;
      if (
        apiErr?.status === 409 ||
        apiErr?.code === 'POLICY_VERSION_CONFLICT' ||
        apiErr?.code === 'VERSION_ALREADY_EXISTS' ||
        apiErr?.code === 'SHIFT_IN_USE_BY_ACTIVE_ASSIGNMENTS' ||
        apiErr?.code === 'SHIFT_CHANGE_CONFLICT' ||
        apiErr?.code === 'SHIFT_ASSIGNMENT_CONFLICT'
      ) {
        setV2ConflictCode(apiErr?.code || null);
        setV2ConflictError(
          apiErr.message ||
            'Another administrator published a newer attendance policy version. Reload the latest policy before publishing.'
        );
      }
      setSettingsFeedback({
        type: 'error',
        message: apiErr?.message || 'Unable to publish attendance policy.',
      });
    } finally {
      setSettingsSaving(false);
    }
  };

  const handleSave = async () => {
    setSettingsFeedback(null);
    if (activeTab === 'attendance') {
      await handlePublishV2Policy();
      return;
    }

    setSettingsFeedback({
      type: 'success',
      message: 'Your personal preferences were updated for this session.',
    });
    addNotification('Settings Saved', 'Your preferences were updated successfully.', 'system');
  };

  return (
    <div className="space-y-6 sm:space-y-8 animate-fade-in pb-12">
      {/* Header */}
      <div className="bg-white rounded-3xl p-6 sm:p-7 border border-[#E4EAF1] shadow-soft-xs flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <span className="text-xs font-bold uppercase tracking-wider text-[#3D78C5] bg-[#EAF2FB] px-2.5 py-0.5 rounded-full">
            Preferences & Configuration
          </span>
          <h2 className="text-2xl sm:text-3xl font-extrabold text-[#172033] tracking-tight mt-1.5">
            System Settings
          </h2>
          <p className="text-xs sm:text-sm text-[#667085] mt-1">
            Configure biometric rules, shift schedules, alerts, and security preferences.
          </p>
        </div>

        {activeTab !== 'leave-policy' && (
          <button
            onClick={() => void handleSave()}
            disabled={settingsSaving}
            className="px-5 py-3 rounded-2xl font-extrabold text-xs sm:text-sm text-white bg-[#123B66] hover:bg-[#1b4e82] shadow-soft-xs transition-colors flex items-center justify-center gap-2 self-start sm:self-auto disabled:opacity-50"
          >
            <Save className="w-4 h-4 text-[#F5C542]" />
            <span>Save Changes</span>
          </button>
        )}
      </div>

      {/* Grid: Settings Tabs Navigation & Settings Card Panels */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Navigation Tabs (3 cols) */}
        <div className="lg:col-span-3 bg-white rounded-3xl p-3 border border-[#E4EAF1] shadow-soft-xs space-y-1">
          {[
            { id: 'profile' as const, label: 'Profile Settings', icon: User },
            ...(role === 'admin'
              ? [
                  { id: 'attendance' as const, label: 'Attendance Settings', icon: Clock },
                  { id: 'leave-policy' as const, label: 'Leave Policy', icon: CalendarRange },
                ]
              : []),
            { id: 'notifications' as const, label: 'Notification Settings', icon: Bell },
            { id: 'security' as const, label: 'Security & Auth', icon: Shield },
            { id: 'appearance' as const, label: 'Appearance', icon: Palette },
            ...(role === 'admin'
              ? [
                  { id: 'billing' as const, label: 'Billing & Subscription', icon: CreditCard },
                  { id: 'storage' as const, label: 'Storage & Usage', icon: HardDrive },
                  { id: 'database' as const, label: 'Database & Sync', icon: Database },
                  { id: 'package' as const, label: 'Package & Modules', icon: Receipt },
                ]
              : []),
          ].map((item) => {
            const Icon = item.icon;
            const isActive = activeTab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => setActiveTab(item.id)}
                className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl font-bold text-xs transition-all ${
                  isActive
                    ? 'bg-[#123B66] text-white shadow-soft-xs'
                    : 'text-[#667085] hover:bg-[#F8FAFC] hover:text-[#172033]'
                }`}
              >
                <Icon className={`w-4 h-4 ${isActive ? 'text-[#F5C542]' : 'text-[#667085]'}`} />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>

        {/* Content Panel (9 cols) */}
        <div className="lg:col-span-9 bg-white rounded-3xl p-6 sm:p-8 border border-[#E4EAF1] shadow-soft-xs">
          {/* Profile Settings */}
          {activeTab === 'profile' && (
            <div className="space-y-6">
              <h3 className="font-extrabold text-[#172033] text-lg pb-3 border-b border-[#E4EAF1]">
                Profile Preferences
              </h3>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="text-xs font-bold text-[#172033] block mb-1">Display Name</label>
                  <input
                    type="text"
                    defaultValue={user?.name}
                    className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium focus:outline-none focus:border-[#3D78C5]"
                  />
                </div>

                <div>
                  <label className="text-xs font-bold text-[#172033] block mb-1">Work Email</label>
                  <input
                    type="email"
                    defaultValue={user?.email}
                    disabled
                    className="w-full px-3 py-2 bg-[#F1F5F9] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm text-[#667085] cursor-not-allowed"
                  />
                </div>

                <div>
                  <label className="text-xs font-bold text-[#172033] block mb-1">Department</label>
                  <input
                    type="text"
                    defaultValue={user?.department}
                    disabled
                    className="w-full px-3 py-2 bg-[#F1F5F9] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm text-[#667085] cursor-not-allowed"
                  />
                </div>

                <div>
                  <label className="text-xs font-bold text-[#172033] block mb-1">Timezone</label>
                  <select className="w-full px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs sm:text-sm font-medium">
                    <option>(GMT+05:30) India Standard Time (IST)</option>
                    <option>(GMT+00:00) UTC</option>
                    <option>(GMT-05:00) Eastern Time (EST)</option>
                  </select>
                </div>
              </div>
            </div>
          )}


          {/* Attendance Settings */}
          {activeTab === 'attendance' && (
            <div className="space-y-6">
              <AttendancePolicyV2Editor
                role={role}
                loading={settingsLoading}
                saving={settingsSaving}
                draft={v2Draft}
                setDraft={setV2Draft}
                pointer={v2Pointer}
                effectiveVersion={v2EffectiveVersion}
                scheduledFutureVersions={v2ScheduledVersions}
                versions={v2Versions}
                loadError={v2LoadError}
                conflictError={v2ConflictError}
                conflictCode={v2ConflictCode}
                onReloadPolicy={() => void loadAttendancePolicyData()}
                onPublish={() => void handlePublishV2Policy()}
              />

              {role === 'admin' && (
                <div className="pt-4 border-t border-[#E4EAF1] space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <span className="text-xs font-bold text-[#172033] block">
                        Automatic Absence Processing Status
                      </span>
                      <span className="text-[11px] text-[#667085]">
                        Runs after configured shift cutoff; never overwrites Present, Leave, Holiday, or Regularization records.
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <input
                        type="date"
                        value={absenceRunDate}
                        onChange={(e) => setAbsenceRunDate(e.target.value)}
                        className="px-2.5 py-1.5 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl text-xs"
                      />
                      <button
                        type="button"
                        disabled={absenceRunBusy}
                        onClick={() => void handleRunAbsenceProcessing()}
                        className="px-3 py-1.5 rounded-xl bg-[#123B66] text-white text-xs font-bold hover:bg-[#0f3154] disabled:opacity-60"
                      >
                        {absenceRunBusy ? 'Processing...' : 'Run Absence Check'}
                      </button>
                    </div>
                  </div>
                  {absenceRunError && (
                    <div className="p-2.5 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700 font-medium">
                      {absenceRunError}
                    </div>
                  )}
                  {absenceRuns.length > 0 && (
                    <div className="space-y-1.5 max-h-48 overflow-y-auto pr-1">
                      {absenceRuns.slice(0, 8).map((r) => (
                        <div
                          key={r.runId}
                          className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-xl bg-[#F8FAFC] border border-[#E4EAF1] text-[11px]"
                        >
                          <div className="font-semibold text-[#172033]">
                            {r.targetDate} ({r.timezone}) —{' '}
                            <span
                              className={
                                r.status === 'partial_failure'
                                  ? 'text-red-600'
                                  : r.status === 'paused_for_continuation' || r.status === 'skipped_before_cutoff'
                                    ? 'text-amber-700'
                                    : r.status === 'running'
                                      ? 'text-blue-700'
                                      : r.status === 'locked'
                                        ? 'text-slate-600'
                                        : 'text-emerald-700'
                              }
                            >
                              {r.status}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-[#475467] font-mono">
                              Marked: {r.markedAbsentCount ?? 0} | Excluded: {r.excludedCount ?? 0} | Existing: {r.alreadyRecordedCount ?? 0} | Failed: {r.failedCount ?? 0}
                            </span>
                            {r.status === 'partial_failure' && (
                              <button
                                type="button"
                                disabled={absenceRunBusy}
                                onClick={() =>
                                  void handleRunAbsenceProcessing(r.targetDate, {
                                    retryFailedOnly: true,
                                    action: 'retry_failed',
                                  })
                                }
                                className="px-2.5 py-1 rounded-lg bg-red-600 text-white text-[11px] font-bold hover:bg-red-700 disabled:opacity-50"
                              >
                                {absenceRunBusy ? 'Retrying...' : 'Retry Failed'}
                              </button>
                            )}
                            {r.status === 'paused_for_continuation' && (
                              <button
                                type="button"
                                disabled={absenceRunBusy}
                                onClick={() =>
                                  void handleRunAbsenceProcessing(r.targetDate, {
                                    action: 'process_absences',
                                  })
                                }
                                className="px-2.5 py-1 rounded-lg bg-amber-600 text-white text-[11px] font-bold hover:bg-amber-700 disabled:opacity-50"
                              >
                                {absenceRunBusy ? 'Resuming...' : 'Resume Run'}
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* D4: Configurable Weekly Off Days */}
              <div className="pt-4 border-t border-[#E4EAF1] space-y-3">
                <div>
                  <span className="text-xs font-bold text-[#172033] block">
                    Configured Weekly Off Days
                  </span>
                  <span className="text-[11px] text-[#667085]">
                    Applies across attendance calendars, leave working-day checks, payable days, and site allowance eligibility.
                  </span>
                </div>
                <div className="flex flex-wrap gap-2">
                  {[
                    { dow: 0, label: 'Sunday' },
                    { dow: 1, label: 'Monday' },
                    { dow: 2, label: 'Tuesday' },
                    { dow: 3, label: 'Wednesday' },
                    { dow: 4, label: 'Thursday' },
                    { dow: 5, label: 'Friday' },
                    { dow: 6, label: 'Saturday' },
                  ].map((d) => {
                    const active = weeklyOffDays.includes(d.dow);
                    return (
                      <button
                        key={d.dow}
                        type="button"
                        disabled={role !== 'admin'}
                        onClick={() =>
                          setWeeklyOffDays((prev) =>
                            prev.includes(d.dow)
                              ? prev.filter((x) => x !== d.dow)
                              : [...prev, d.dow].sort((a, b) => a - b)
                          )
                        }
                        className={`px-3 py-1.5 rounded-xl text-xs font-bold border transition-colors disabled:opacity-60 ${
                          active
                            ? 'bg-[#123B66] text-white border-[#123B66]'
                            : 'bg-white text-[#667085] border-[#E4EAF1] hover:bg-[#F8FAFC]'
                        }`}
                      >
                        {d.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* D4: Configurable Company Holidays (2026, 2027 & Future Years) */}
              <div className="pt-4 border-t border-[#E4EAF1] space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="text-xs font-bold text-[#172033] block">
                      Company Holidays Calendar ({holidays.length} configured)
                    </span>
                    <span className="text-[11px] text-[#667085]">
                      Supports 2026, 2027 and any future year cleanly without hardcoded lockouts.
                    </span>
                  </div>
                  {role === 'admin' && (
                    <button
                      type="button"
                      onClick={() => {
                        const existingDates = new Set(holidays.map((h) => h.date));
                        const merged = [...holidays];
                        for (const defH of DEFAULT_COMPANY_HOLIDAYS) {
                          if (!existingDates.has(defH.date)) merged.push(defH);
                        }
                        setHolidays(merged.sort((a, b) => a.date.localeCompare(b.date)));
                      }}
                      className="px-3 py-1.5 rounded-xl text-[11px] font-bold text-[#123B66] bg-[#EAF2FB] hover:bg-[#d8e8fa] border border-[#CBE0F7]"
                    >
                      + Merge Default 2026–2027 Holidays
                    </button>
                  )}
                </div>

                {role === 'admin' && (
                  <div className="grid grid-cols-1 sm:grid-cols-4 gap-2 text-xs">
                    <input
                      type="date"
                      value={newHolidayDate}
                      onChange={(e) => setNewHolidayDate(e.target.value)}
                      className="px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl font-mono"
                    />
                    <input
                      type="text"
                      placeholder="Holiday name (e.g. Pongal 2027)"
                      value={newHolidayName}
                      onChange={(e) => setNewHolidayName(e.target.value)}
                      className="sm:col-span-2 px-3 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl"
                    />
                    <div className="flex gap-2">
                      <select
                        value={newHolidayType}
                        onChange={(e) => setNewHolidayType(e.target.value as any)}
                        className="flex-1 px-2 py-2 bg-[#F8FAFC] border border-[#E4EAF1] rounded-xl font-semibold"
                      >
                        <option value="National">National</option>
                        <option value="Regional">Regional</option>
                        <option value="Company">Company</option>
                      </select>
                      <button
                        type="button"
                        onClick={() => {
                          if (!/^\d{4}-\d{2}-\d{2}$/.test(newHolidayDate) || !newHolidayName.trim()) return;
                          setHolidays((prev) =>
                            [
                              ...prev.filter((h) => h.date !== newHolidayDate),
                              { date: newHolidayDate, name: newHolidayName.trim(), type: newHolidayType },
                            ].sort((a, b) => a.date.localeCompare(b.date))
                          );
                          setNewHolidayDate('');
                          setNewHolidayName('');
                        }}
                        className="px-3 py-2 rounded-xl font-bold text-white bg-[#123B66] hover:bg-[#194c80]"
                      >
                        Add
                      </button>
                    </div>
                  </div>
                )}

                <div className="max-h-56 overflow-y-auto border border-[#E4EAF1] rounded-2xl divide-y divide-[#E4EAF1]/70 bg-[#F8FAFC] text-xs">
                  {holidays.length === 0 ? (
                    <div className="p-3 text-center text-[#667085]">No holidays configured.</div>
                  ) : (
                    holidays.map((h) => (
                      <div key={h.date} className="px-3.5 py-2 flex items-center justify-between gap-2">
                        <div className="flex items-center gap-3 min-w-0">
                          <span className="font-mono font-bold text-[#123B66]">{h.date}</span>
                          <span className="font-semibold text-[#172033] truncate">{h.name}</span>
                          <span className="text-[10px] px-2 py-0.5 rounded-full bg-white border border-[#E4EAF1] text-[#667085]">
                            {h.type}
                          </span>
                        </div>
                        {role === 'admin' && (
                          <button
                            type="button"
                            onClick={() => setHolidays((prev) => prev.filter((x) => x.date !== h.date))}
                            className="text-[11px] font-bold text-red-600 hover:underline shrink-0"
                          >
                            Remove
                          </button>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          )}


          {/* Notifications Settings */}
          {activeTab === 'notifications' && (
            <div className="space-y-6">
              <h3 className="font-extrabold text-[#172033] text-lg pb-3 border-b border-[#E4EAF1]">
                Notification & Alert Preferences
              </h3>

              <div className="space-y-3">
                <label className="flex items-center justify-between p-3.5 bg-[#F8FAFC] rounded-2xl border border-[#E4EAF1] cursor-pointer">
                  <div>
                    <span className="text-xs font-bold text-[#172033] block">
                      Daily Check-out Push Reminder
                    </span>
                    <span className="text-xs text-[#667085]">
                      Notify me 15 minutes before shift end (05:30 PM)
                    </span>
                  </div>
                  <input
                    type="checkbox"
                    defaultChecked
                    className="w-5 h-5 rounded text-[#3D78C5]"
                  />
                </label>

                <label className="flex items-center justify-between p-3.5 bg-[#F8FAFC] rounded-2xl border border-[#E4EAF1] cursor-pointer">
                  <div>
                    <span className="text-xs font-bold text-[#172033] block">
                      Leave Approval Alerts
                    </span>
                    <span className="text-xs text-[#667085]">
                      Instant in-app notice when manager reviews request
                    </span>
                  </div>
                  <input
                    type="checkbox"
                    defaultChecked
                    className="w-5 h-5 rounded text-[#3D78C5]"
                  />
                </label>

                <label className="flex items-center justify-between p-3.5 bg-[#F8FAFC] rounded-2xl border border-[#E4EAF1] cursor-pointer">
                  <div>
                    <span className="text-xs font-bold text-[#172033] block">
                      Weekly Attendance Summary Email
                    </span>
                    <span className="text-xs text-[#667085]">
                      Receive consolidated hours breakdown on Friday evenings
                    </span>
                  </div>
                  <input
                    type="checkbox"
                    checked={emailDigest}
                    onChange={(e) => setEmailDigest(e.target.checked)}
                    className="w-5 h-5 rounded text-[#3D78C5]"
                  />
                </label>
              </div>
            </div>
          )}


          {/* Security */}
          {activeTab === 'security' && (
            <div className="space-y-6">
              <h3 className="font-extrabold text-[#172033] text-lg pb-3 border-b border-[#E4EAF1]">
                Security & Authentication
              </h3>

              <div className="space-y-4">
                <div className="p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] flex items-center justify-between">
                  <div>
                    <span className="text-xs font-bold text-[#172033] block">Session & Role Verification</span>
                    <span className="text-xs text-[#667085]">
                      Secured via Firebase Authentication ID Tokens & server-enforced Custom Claims
                    </span>
                  </div>
                  <span className="text-xs font-bold px-3 py-1 rounded-full bg-emerald-50 text-emerald-700">
                    Active
                  </span>
                </div>

                <div className="p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1]">
                  <span className="text-xs font-bold text-[#172033] block mb-2">Change Password</span>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <input
                      type="password"
                      value={currentPwd}
                      onChange={(e) => setCurrentPwd(e.target.value)}
                      placeholder="Current password"
                      className="px-3 py-2 bg-white border border-[#E4EAF1] rounded-xl text-xs"
                    />
                    <input
                      type="password"
                      value={newPwd}
                      onChange={(e) => setNewPwd(e.target.value)}
                      placeholder="New strong password (min 8 chars)"
                      className="px-3 py-2 bg-white border border-[#E4EAF1] rounded-xl text-xs"
                    />
                  </div>
                  {pwdStatus?.error && (
                    <p className="text-xs text-red-600 font-semibold mt-2">{pwdStatus.error}</p>
                  )}
                  {pwdStatus?.success && (
                    <p className="text-xs text-emerald-700 font-semibold mt-2">{pwdStatus.success}</p>
                  )}
                  <button
                    type="button"
                    disabled={pwdStatus?.busy || !currentPwd || newPwd.length < 8}
                    onClick={() => void handlePasswordUpdate()}
                    className="mt-3 px-4 py-1.5 rounded-xl bg-[#123B66] text-white text-xs font-bold disabled:opacity-50"
                  >
                    {pwdStatus?.busy ? 'Updating...' : 'Update Password'}
                  </button>
                </div>
              </div>
            </div>
          )}


          {/* Appearance */}
          {activeTab === 'appearance' && (
            <div className="space-y-6">
              <h3 className="font-extrabold text-[#172033] text-lg pb-3 border-b border-[#E4EAF1]">
                Interface & Appearance
              </h3>

              <div className="space-y-4">
                <div>
                  <label className="text-xs font-bold text-[#172033] block mb-2">
                    System Theme Style
                  </label>
                  <div className="grid grid-cols-2 gap-3 max-w-sm">
                    <div className="p-3.5 rounded-2xl border-2 border-[#123B66] bg-[#F8FAFC] text-center">
                      <span className="text-xs font-bold text-[#123B66] block">Clean Light HR</span>
                      <span className="text-[10px] text-[#667085]">(Enterprise Default)</span>
                    </div>
                    <div className="p-3.5 rounded-2xl border border-[#E4EAF1] bg-slate-100 text-center opacity-60 cursor-not-allowed">
                      <span className="text-xs font-bold text-[#667085] block">Dark Mode</span>
                      <span className="text-[10px] text-[#667085]">(Restricted by Policy)</span>
                    </div>
                  </div>
                </div>

                <div>
                  <label className="text-xs font-bold text-[#172033] block mb-2">
                    Time Format Display
                  </label>
                  <div className="flex items-center gap-3">
                    <button
                      onClick={() => setTimeFormat('12h')}
                      className={`px-4 py-2 rounded-xl text-xs font-bold ${
                        timeFormat === '12h'
                          ? 'bg-[#123B66] text-white'
                          : 'bg-[#F8FAFC] text-[#667085] border border-[#E4EAF1]'
                      }`}
                    >
                      12-Hour (09:00 AM)
                    </button>
                    <button
                      onClick={() => setTimeFormat('24h')}
                      className={`px-4 py-2 rounded-xl text-xs font-bold ${
                        timeFormat === '24h'
                          ? 'bg-[#123B66] text-white'
                          : 'bg-[#F8FAFC] text-[#667085] border border-[#E4EAF1]'
                      }`}
                    >
                      24-Hour (09:00)
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}


          {/* Database & Sync Settings (Admin Only - Read-Only Security Status) */}
          {activeTab === 'database' && role === 'admin' && (
            <div className="space-y-6">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-[#E4EAF1]">
                <div>
                  <h3 className="font-extrabold text-[#172033] text-lg">
                    Cloud Database & Multi-Device Sync
                  </h3>
                  <p className="text-xs text-[#667085] mt-0.5">
                    Real-time synchronization via tenant-isolated Firebase Firestore. Client database overrides are disabled for security.
                  </p>
                </div>
                <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold bg-emerald-50 text-emerald-700 border border-emerald-200 self-start sm:self-auto">
                  <Lock className="w-3.5 h-3.5" />
                  Config Managed by Server Env
                </span>
              </div>

              {/* Status Card */}
              <div className="p-5 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <div
                      className={`w-3.5 h-3.5 rounded-full shrink-0 ${
                        dbStatus.connected ? 'bg-emerald-500 animate-pulse' : 'bg-amber-400'
                      }`}
                    />
                    <div>
                      <p className="text-sm font-bold text-[#172033]">{dbStatus.name}</p>
                      <p className="text-xs text-[#667085] mt-0.5">{dbStatus.details}</p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={handleTestDb}
                      disabled={testResult?.running}
                      className="px-3.5 py-1.5 rounded-xl text-xs font-bold text-[#123B66] bg-white border border-[#E4EAF1] hover:bg-[#EAF2FB] transition-colors flex items-center gap-1.5 shadow-soft-xs disabled:opacity-50"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 text-[#3D78C5] ${testResult?.running ? 'animate-spin' : ''}`} />
                      <span>{testResult?.running ? 'Testing...' : 'Test Connection'}</span>
                    </button>
                    <span
                      className={`text-xs font-extrabold px-3 py-1 rounded-full ${
                        dbStatus.connected ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'
                      }`}
                    >
                      {dbStatus.connected ? 'Active & Synced' : 'Offline Mode'}
                    </span>
                  </div>
                </div>

                {testResult && !testResult.running && (
                  <div
                    className={`p-3 rounded-xl text-xs flex items-center gap-2 ${
                      testResult.success
                        ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                        : 'bg-red-50 text-red-800 border border-red-200'
                    }`}
                  >
                    {testResult.success ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                    ) : (
                      <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
                    )}
                    <span>{testResult.message}</span>
                  </div>
                )}
              </div>

              {/* Real-time Collections Stats */}
              <div>
                <h4 className="text-xs font-bold text-[#172033] uppercase tracking-wider mb-3">
                  Live Cloud Collections
                </h4>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  <div className="p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1]">
                    <span className="text-[11px] font-medium text-[#667085] block">Employees</span>
                    <span className="text-xl font-extrabold text-[#123B66] mt-1 block">{employees.length}</span>
                    <span className="text-[10px] text-emerald-600 font-semibold mt-1 block">Live Firestore</span>
                  </div>
                  <div className="p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1]">
                    <span className="text-[11px] font-medium text-[#667085] block">Leave Requests</span>
                    <span className="text-xl font-extrabold text-[#123B66] mt-1 block">{leaveRequests.length}</span>
                    <span className="text-[10px] text-emerald-600 font-semibold mt-1 block">Live Firestore</span>
                  </div>
                  <div className="p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1]">
                    <span className="text-[11px] font-medium text-[#667085] block">Attendance Punches</span>
                    <span className="text-xl font-extrabold text-[#123B66] mt-1 block">{attendanceHistory.length}</span>
                    <span className="text-[10px] text-emerald-600 font-semibold mt-1 block">Live Firestore</span>
                  </div>
                  <div className="p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1]">
                    <span className="text-[11px] font-medium text-[#667085] block">Regularizations</span>
                    <span className="text-xl font-extrabold text-[#123B66] mt-1 block">{regularizationRequests.length}</span>
                    <span className="text-[10px] text-emerald-600 font-semibold mt-1 block">Live Firestore</span>
                  </div>
                </div>
              </div>

              {/* Multi-Device Sync Explanation */}
              <div className="p-4 rounded-2xl bg-[#EAF2FB] border border-[#CBE0F7] text-xs text-[#123B66] space-y-1.5">
                <p className="font-bold">Multi-Device Real-Time Sync is Active</p>
                <p className="text-[11px] text-[#334155] leading-relaxed">
                  When an employee punches attendance or submits a leave application on one laptop, Firebase Firestore pushes the update immediately to all other connected laptops within 1-2 seconds via real-time listeners.
                </p>
              </div>
            </div>
          )}


          {/* Package & Modules Entitlement (Read-Only for Company Admin; Platform Managed) */}
          {activeTab === 'package' && role === 'admin' && (
            <div className="space-y-6">
              <div className="pb-3 border-b border-[#E4EAF1]">
                <h3 className="font-extrabold text-[#172033] text-lg">
                  Company Package & Feature Entitlement
                </h3>
                <p className="text-xs text-[#667085] mt-0.5">
                  Subscription tier for Company ID: <strong className="text-[#123B66]">{companyId}</strong>. Package entitlements are locked and managed centrally by Aten Systems Platform Billing.
                </p>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div
                  className={`p-5 rounded-2xl border text-left ${
                    !claimsEnabled
                      ? 'border-[#123B66] bg-[#EAF2FB] ring-2 ring-[#123B66]/20'
                      : 'border-[#E4EAF1] bg-[#F8FAFC] opacity-75'
                  }`}
                >
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-sm font-extrabold text-[#172033]">HRMS Standard</span>
                    {!claimsEnabled && (
                      <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full bg-[#123B66] text-white">
                        Active
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-[#667085] leading-relaxed">
                    Core attendance, GPS geofencing, leave management, regularizations, and salary attendance reports. Claims module hidden & locked.
                  </p>
                </div>

                <div
                  className={`p-5 rounded-2xl border text-left ${
                    claimsEnabled
                      ? 'border-[#123B66] bg-[#EAF2FB] ring-2 ring-[#123B66]/20'
                      : 'border-[#E4EAF1] bg-[#F8FAFC] opacity-75'
                  }`}
                >
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-sm font-extrabold text-[#172033] flex items-center gap-1.5">
                      <Sparkles className="w-4 h-4 text-[#D4A31C]" />
                      HRMS + Claims
                    </span>
                    {claimsEnabled && (
                      <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full bg-emerald-600 text-white">
                        Active
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-[#667085] leading-relaxed">
                    Full HRMS suite plus Monthly Expense Claims, Site Advances, Automatic Site Allowance, Multi-tier Approvals, Payments & Excel Reports.
                  </p>
                </div>
              </div>

              <div className="p-4 rounded-2xl bg-[#F8FAFC] border border-[#E4EAF1] text-xs text-[#667085] flex items-center justify-between gap-3">
                <span>
                  Last updated by <strong className="text-[#172033]">{entitlement.updatedBy}</strong> •{' '}
                  <span className="font-mono">{new Date(entitlement.updatedAt).toLocaleString()}</span>
                </span>
                <span className="inline-flex items-center gap-1 font-bold text-[#123B66]">
                  <Lock className="w-3.5 h-3.5" /> Read-Only
                </span>
              </div>
            </div>
          )}

          {/* Storage & Usage Settings (Company Admin) */}
          {activeTab === 'storage' && role === 'admin' && (
            <div className="space-y-6">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pb-3 border-b border-[#E4EAF1]">
                <div>
                  <h3 className="font-extrabold text-[#172033] text-lg">Storage & Usage</h3>
                  <p className="text-xs text-[#667085]">
                    Monitor company storage allocation, category breakdown, and request additional capacity.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={reconcilingStorage}
                  onClick={() => void handleStorageReconcile()}
                  className="px-3.5 py-2 rounded-xl border border-[#E4EAF1] bg-[#F8FAFC] hover:bg-[#EAF2FB] text-xs font-bold text-[#123B66] inline-flex items-center gap-1.5 self-start"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${reconcilingStorage ? 'animate-spin' : ''}`} />
                  <span>{reconcilingStorage ? 'Reconciling...' : 'Reconcile Storage'}</span>
                </button>
              </div>

              {storageError && (
                <div className="p-3 rounded-xl border border-red-200 bg-red-50 text-xs font-semibold text-red-700">
                  {storageError}
                </div>
              )}
              {storageSuccess && (
                <div className="p-3 rounded-xl border border-emerald-200 bg-emerald-50 text-xs font-semibold text-emerald-800">
                  {storageSuccess}
                </div>
              )}

              {storageLoading && !storageStatus ? (
                <div className="p-6 text-center text-xs font-semibold text-[#667085]">Loading storage usage...</div>
              ) : storageStatus ? (
                <>
                  {getStorageWarningMeta(storageStatus.warningLevel).message && (
                    <div
                      className={`p-3.5 rounded-2xl border text-xs font-semibold ${
                        getStorageWarningMeta(storageStatus.warningLevel).bannerClass
                      }`}
                    >
                      {getStorageWarningMeta(storageStatus.warningLevel).message}
                    </div>
                  )}

                  <div className="rounded-2xl border border-[#E4EAF1] bg-[#F8FAFC] p-4 space-y-3">
                    <div className="flex items-center justify-between flex-wrap gap-2">
                      <div>
                        <p className="text-xs font-bold text-[#667085] uppercase tracking-wider">Current Allocation</p>
                        <p className="text-xl font-extrabold text-[#172033] mt-0.5">
                          {formatStorageBytes(storageStatus.storageUsedBytes)}{' '}
                          <span className="text-sm font-semibold text-[#667085]">
                            / {storageStatus.storageQuotaBytes ? formatStorageBytes(storageStatus.storageQuotaBytes) : 'Quota not configured'}
                          </span>
                        </p>
                      </div>
                      {storageStatus.storageQuotaBytes ? (
                        <span
                          className={`px-3 py-1 rounded-full text-xs font-bold border ${
                            getStorageWarningMeta(storageStatus.warningLevel).badgeClass
                          }`}
                        >
                          {storageStatus.usagePercent}% — {getStorageWarningMeta(storageStatus.warningLevel).label}
                        </span>
                      ) : null}
                    </div>

                    {storageStatus.storageQuotaBytes ? (
                      <div className="w-full h-2.5 bg-[#E4EAF1] rounded-full overflow-hidden">
                        <div
                          className={`h-full transition-all ${getStorageWarningMeta(storageStatus.warningLevel).barClass}`}
                          style={{ width: `${Math.min(100, storageStatus.usagePercent)}%` }}
                        />
                      </div>
                    ) : null}

                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2">
                      <div className="bg-white rounded-xl border border-[#E4EAF1] p-3">
                        <p className="text-[11px] font-bold text-[#667085]">Claims Receipts</p>
                        <p className="text-sm font-extrabold text-[#172033] mt-0.5">
                          {formatStorageBytes(storageStatus.storageCategoryBytes.claims)}
                        </p>
                      </div>
                      <div className="bg-white rounded-xl border border-[#E4EAF1] p-3">
                        <p className="text-[11px] font-bold text-[#667085]">Profile Avatars</p>
                        <p className="text-sm font-extrabold text-[#172033] mt-0.5">
                          {formatStorageBytes(storageStatus.storageCategoryBytes.avatars)}
                        </p>
                      </div>
                      <div className="bg-white rounded-xl border border-[#E4EAF1] p-3">
                        <p className="text-[11px] font-bold text-[#667085]">Company Branding</p>
                        <p className="text-sm font-extrabold text-[#172033] mt-0.5">
                          {formatStorageBytes(storageStatus.storageCategoryBytes.branding)}
                        </p>
                      </div>
                      <div className="bg-white rounded-xl border border-[#E4EAF1] p-3">
                        <p className="text-[11px] font-bold text-[#667085]">Leave Attachments</p>
                        <p className="text-sm font-extrabold text-[#172033] mt-0.5">
                          {formatStorageBytes(storageStatus.storageCategoryBytes.leaves)}
                        </p>
                      </div>
                    </div>

                    <p className="text-[11px] text-[#667085]">
                      Total tracked files: <strong>{storageStatus.storageFileCount}</strong>
                      {storageStatus.storageReconciledAt
                        ? ` • Last reconciled: ${new Date(storageStatus.storageReconciledAt).toLocaleString()}`
                        : ''}
                    </p>
                  </div>

                  <form onSubmit={handleSubmitStorageRequest} className="rounded-2xl border border-[#E4EAF1] p-4 space-y-3">
                    <h4 className="text-sm font-extrabold text-[#172033]">Request Additional Storage</h4>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                      <label className="space-y-1">
                        <span className="font-bold text-[#172033]">Requested Total Quota</span>
                        <div className="flex items-center gap-1.5">
                          <input
                            type="number"
                            min="1"
                            step="any"
                            value={reqQuotaVal}
                            onChange={(e) => setReqQuotaVal(e.target.value)}
                            placeholder="e.g. 2"
                            className="w-full px-3 py-2 rounded-xl border border-[#E4EAF1] bg-[#F8FAFC] font-mono"
                          />
                          <select
                            value={reqQuotaUnit}
                            onChange={(e) => setReqQuotaUnit(e.target.value as 'MB' | 'GB')}
                            className="px-2.5 py-2 rounded-xl border border-[#E4EAF1] bg-[#F8FAFC] font-bold"
                          >
                            <option value="MB">MB</option>
                            <option value="GB">GB</option>
                          </select>
                        </div>
                      </label>
                      <label className="space-y-1 sm:col-span-2">
                        <span className="font-bold text-[#172033]">Business Reason</span>
                        <input
                          type="text"
                          value={reqReason}
                          onChange={(e) => setReqReason(e.target.value)}
                          placeholder="e.g. Monthly claims receipt volume increased"
                          className="w-full px-3 py-2 rounded-xl border border-[#E4EAF1] bg-[#F8FAFC]"
                        />
                      </label>
                    </div>
                    <div className="flex justify-end">
                      <button
                        type="submit"
                        disabled={reqSubmitting}
                        className="px-4 py-2 rounded-xl bg-[#123B66] text-white text-xs font-bold hover:bg-[#1a4a7f] disabled:opacity-50"
                      >
                        {reqSubmitting ? 'Submitting...' : 'Submit Storage Request'}
                      </button>
                    </div>
                  </form>

                  {storageStatus.requests && storageStatus.requests.length > 0 && (
                    <div className="space-y-2">
                      <h4 className="text-xs font-extrabold uppercase tracking-wider text-[#667085]">
                        Storage Request History
                      </h4>
                      <div className="overflow-x-auto rounded-2xl border border-[#E4EAF1]">
                        <table className="w-full text-left text-xs">
                          <thead className="bg-[#F8FAFC] text-[#667085] text-[11px] uppercase">
                            <tr>
                              <th className="px-4 py-2.5">Requested</th>
                              <th className="px-4 py-2.5">Reason</th>
                              <th className="px-4 py-2.5">Status</th>
                              <th className="px-4 py-2.5">Submitted</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-[#E4EAF1]">
                            {storageStatus.requests.map((r) => (
                              <tr key={r.requestId || r.id}>
                                <td className="px-4 py-2.5 font-bold text-[#172033]">
                                  {formatStorageBytes(r.requestedQuotaBytes)}
                                </td>
                                <td className="px-4 py-2.5 text-[#667085]">{r.reason}</td>
                                <td className="px-4 py-2.5">
                                  <span
                                    className={`inline-flex px-2 py-0.5 rounded-full text-[11px] font-bold ${
                                      r.status === 'Approved'
                                        ? 'bg-emerald-50 text-emerald-700'
                                        : r.status === 'Rejected'
                                        ? 'bg-red-50 text-red-700'
                                        : 'bg-amber-50 text-amber-700'
                                    }`}
                                  >
                                    {r.status}
                                  </span>
                                </td>
                                <td className="px-4 py-2.5 text-[#667085]">
                                  {new Date(r.createdAt).toLocaleDateString()}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                </>
              ) : null}
            </div>
          )}

          {/* Leave Policy Tab (Admin Only) */}
          {activeTab === 'leave-policy' && role === 'admin' && (
            <LeavePolicySettingsPanel />
          )}

          {/* Billing & Subscription Tab (Admin Only) */}
          {activeTab === 'billing' && role === 'admin' && (
            <CompanyBillingPage />
          )}

          {settingsFeedback && (
            <div
              className={`mt-5 p-3 rounded-xl border text-xs font-semibold flex items-center justify-between gap-2 ${
                settingsFeedback.type === 'error'
                  ? 'bg-red-50 border-red-200 text-red-700'
                  : 'bg-emerald-50 border-emerald-200 text-emerald-800'
              }`}
            >
              <span>{settingsFeedback.message}</span>
            </div>
          )}

          {activeTab !== 'leave-policy' && (
            <div className="pt-6 mt-6 border-t border-[#E4EAF1] flex justify-end">
              <button
                onClick={() => void handleSave()}
                disabled={settingsSaving}
                className="px-6 py-2.5 rounded-xl font-bold text-xs text-white bg-[#123B66] hover:bg-[#1a4a7f] transition-colors disabled:opacity-50"
              >
                {settingsSaving ? 'Saving...' : 'Save Section Preferences'}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
