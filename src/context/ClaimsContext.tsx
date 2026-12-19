import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from './AuthContext';
import { useAttendance } from './AttendanceContext';
import {
  advanceActionApi,
  recordClaimPaymentApi,
  reviewClaimApi,
  siteAllowanceApi,
  submitClaimApi,
  updateClaimsSettingsApi,
} from '../services/authApi';
import {
  ClaimsAccessScope,
  claimsDbService,
  getRecentClaimsMonthKey,
  purgeLegacyClaimsLocalCache,
} from '../services/claimsDbService';
import {
  ClaimAuditLog,
  ClaimPayment,
  ClaimRevision,
  CompanyClaimsSettings,
  CompanyEntitlement,
  MonthlyClaim,
  SiteAdvance,
  SiteAllowanceRun,
  SiteVisit,
} from '../types/claims';
import {
  buildDefaultClaimsSettings,
  buildDefaultDesignationCaps,
  buildDefaultEntitlement,
  DEFAULT_COMPANY_ID,
} from '../utils/claimsDefaults';
import { formatPaiseAsINR, MONEY_PRECISION_VERSION, roundINR } from '../utils/claimsCurrency';
import {
  generateClientIdempotencyKey,
  getPaymentAmountPaise,
  inspectClaimsDataIntegrity,
  syncClaimsSettingsMoneyFields,
} from '../utils/claimsMoneyHelpers';
import {
  checkSubmissionDeadline,
  evaluateClaimRulesAndTotals,
} from '../utils/claimsValidation';
import { getIstNowParts } from '../utils/dateUtils';
import { getAssignedEmployeesForManager } from '../utils/managerScope';

interface ClaimsContextType {
  companyId: string;
  entitlement: CompanyEntitlement;
  claimsEnabled: boolean;
  isLoadingClaims: boolean;
  claimsSettings: CompanyClaimsSettings;
  claims: MonthlyClaim[];
  advances: SiteAdvance[];
  payments: ClaimPayment[];
  siteAllowanceRuns: SiteAllowanceRun[];
  moneyIntegrityWarnings: string[];
  updateClaimsSettings: (updated: Partial<CompanyClaimsSettings>) => Promise<void>;
  getClaimRevisions: (claimId: string) => Promise<ClaimRevision[]>;
  getClaimAuditLogs: (claimId: string) => Promise<ClaimAuditLog[]>;
  saveClaimDraft: (claimMonthKey: string, visits: SiteVisit[]) => Promise<MonthlyClaim>;
  submitMonthlyClaim: (claimMonthKey: string, visits: SiteVisit[]) => Promise<MonthlyClaim>;
  reviewClaim: (params: {
    claimId: string;
    action:
      | 'manager_approve'
      | 'manager_reject'
      | 'manager_return'
      | 'admin_edit'
      | 'admin_approve'
      | 'admin_partial_approve'
      | 'admin_reject'
      | 'admin_return';
    comments?: string;
    reductionReason?: string;
    expenseEdits?: Array<{
      expenseId: string;
      approvedAmount: number;
      approvedPaise?: number;
      reductionReason?: string;
    }>;
    idempotencyKey?: string;
  }) => Promise<MonthlyClaim>;
  generateMonthlySiteAllowance: (params: {
    employeeId: string;
    claimMonthKey: string;
    idempotencyKey?: string;
  }) => Promise<{ claim: MonthlyClaim; run: SiteAllowanceRun }>;
  adjustOrRejectSiteAllowance: (params: {
    action: 'adjust' | 'reject';
    claimId: string;
    approvedAmount?: number;
    approvedPaise?: number;
    reason: string;
    idempotencyKey?: string;
  }) => Promise<MonthlyClaim>;
  manageAdvance: (payload: Record<string, any>) => Promise<SiteAdvance>;
  recordClaimPayment: (params: {
    claimId: string;
    amountPaid: number;
    amountPaidPaise?: number;
    paymentDate: string;
    paymentMode: 'Cash' | 'Bank Transfer' | 'UPI';
    referenceNo?: string;
    remarks?: string;
    idempotencyKey?: string;
  }) => Promise<{ payment: ClaimPayment; claim: MonthlyClaim }>;
  refreshClaimsData: () => Promise<void>;
  claimsLoadError: string | null;
  loadHistoricalFinancials: (params?: { startMonthKey?: string; endMonthKey?: string }) => Promise<void>;
  ensureHistoricalFinancialsForMonth: (monthKey: string) => Promise<void>;
  retryHistoricalFinancials: () => Promise<void>;
  isLoadingHistoricalFinancials: boolean;
  historicalFinancialsError: string | null;
  isHistoricalFinancialsReady: boolean;
}

const ClaimsContext = createContext<ClaimsContextType | undefined>(undefined);

export const ClaimsProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user, role, isAuthenticated } = useAuth();
  const { employees, addNotification } = useAttendance();

  const companyId = user?.companyId || DEFAULT_COMPANY_ID;

  const [entitlement, setEntitlement] = useState<CompanyEntitlement>(() =>
    buildDefaultEntitlement(companyId)
  );
  const [claimsSettings, setClaimsSettings] = useState<CompanyClaimsSettings>(() =>
    buildDefaultClaimsSettings(companyId)
  );
  const [claims, setClaims] = useState<MonthlyClaim[]>([]);
  const [advances, setAdvances] = useState<SiteAdvance[]>([]);
  const [payments, setPayments] = useState<ClaimPayment[]>([]);
  const [siteAllowanceRuns, setSiteAllowanceRuns] = useState<SiteAllowanceRun[]>([]);
  const [isLoadingClaims, setIsLoadingClaims] = useState<boolean>(true);
  const [claimsLoadError, setClaimsLoadError] = useState<string | null>(null);
  const [isLoadingHistoricalFinancials, setIsLoadingHistoricalFinancials] = useState<boolean>(false);
  const [historicalFinancialsError, setHistoricalFinancialsError] = useState<string | null>(null);
  const [loadedHistoricalKey, setLoadedHistoricalKey] = useState<string | null>(null);
  const [requestedHistoricalMonthKey, setRequestedHistoricalMonthKey] = useState<string>('All');
  const historicalSeqRef = useRef(0);
  const historicalAbortRef = useRef<AbortController | null>(null);
  const operationalRefreshSeqRef = useRef(0);

  const teamEmployeeIds = useMemo(() => {
    if (role !== 'manager' || !user?.employeeId) return [];
    return getAssignedEmployeesForManager(employees, user.employeeId).map((e) => e.employeeId);
  }, [role, employees, user?.employeeId]);

  const accessScope = useMemo<ClaimsAccessScope | null>(() => {
    if (!isAuthenticated || !user?.companyId || !user?.employeeId) return null;
    return {
      companyId: user.companyId,
      role,
      employeeId: user.employeeId,
      teamEmployeeIds,
    };
  }, [isAuthenticated, user?.companyId, user?.employeeId, role, teamEmployeeIds]);

  const clearClaimsState = useCallback(() => {
    historicalSeqRef.current += 1;
    historicalAbortRef.current?.abort();
    historicalAbortRef.current = null;
    operationalRefreshSeqRef.current += 1;
    setClaims([]);
    setAdvances([]);
    setPayments([]);
    setSiteAllowanceRuns([]);
    setLoadedHistoricalKey(null);
    setHistoricalFinancialsError(null);
    setIsLoadingHistoricalFinancials(false);
  }, []);

  const loadAll = useCallback(async () => {
    if (!isAuthenticated || !user?.companyId || !user?.employeeId) {
      purgeLegacyClaimsLocalCache();
      setEntitlement(buildDefaultEntitlement(DEFAULT_COMPANY_ID));
      setClaimsSettings(buildDefaultClaimsSettings(DEFAULT_COMPANY_ID));
      clearClaimsState();
      setIsLoadingClaims(false);
      return;
    }

    try {
      const ent = await claimsDbService.getCompanyEntitlement(companyId);
      setEntitlement(ent);

      if (!ent.claimsEnabled) {
        setClaimsSettings(buildDefaultClaimsSettings(companyId));
        clearClaimsState();
        return;
      }

      const scope: ClaimsAccessScope = {
        companyId,
        role,
        employeeId: user.employeeId,
        teamEmployeeIds,
      };

      const [settings, loadedClaims, loadedAdvances, loadedPayments, loadedRuns] =
        await Promise.all([
          claimsDbService.getClaimsSettings(companyId),
          claimsDbService.getClaims(scope),
          claimsDbService.getAdvances(scope),
          claimsDbService.getPayments(scope),
          claimsDbService.getSiteAllowanceRuns(scope),
        ]);

      setClaimsSettings(settings);
      setClaims(loadedClaims);
      setAdvances(loadedAdvances);
      setPayments(loadedPayments);
      setSiteAllowanceRuns(loadedRuns);
    } catch (err) {
      console.warn('Claims module initialization failed closed:', err);
      setEntitlement(buildDefaultEntitlement(companyId));
      clearClaimsState();
    } finally {
      setIsLoadingClaims(false);
    }
  }, [companyId, isAuthenticated, user?.companyId, user?.employeeId, role, teamEmployeeIds, clearClaimsState]);

  const buildHistoricalRangeKey = useCallback(
    (monthKey: string) =>
      `${accessScope?.companyId || ''}:${accessScope?.role || ''}:${accessScope?.employeeId || ''}:${monthKey}`,
    [accessScope?.companyId, accessScope?.role, accessScope?.employeeId]
  );

  const refreshOperationalFinancials = useCallback(async () => {
    if (!accessScope || !entitlement.claimsEnabled) return;
    const seq = ++operationalRefreshSeqRef.current;
    try {
      const [loadedAdvances, loadedPayments, loadedRuns] = await Promise.all([
        claimsDbService.getOperationalAdvances(accessScope, { throwOnError: true }),
        claimsDbService.getOperationalPayments(accessScope, { throwOnError: true }),
        claimsDbService.getOperationalSiteAllowanceRuns(accessScope, { throwOnError: true }),
      ]);
      if (seq === operationalRefreshSeqRef.current) {
        setAdvances((prev) => {
          const m = new Map<string, SiteAdvance>();
          prev.forEach((x) => m.set(x.id, x));
          loadedAdvances.forEach((x) => m.set(x.id, x));
          return Array.from(m.values());
        });
        setPayments((prev) => {
          const m = new Map<string, ClaimPayment>();
          prev.forEach((x) => m.set(x.id, x));
          loadedPayments.forEach((x) => m.set(x.id, x));
          return Array.from(m.values());
        });
        setSiteAllowanceRuns((prev) => {
          const m = new Map<string, SiteAllowanceRun>();
          prev.forEach((x) => m.set(x.id, x));
          loadedRuns.forEach((x) => m.set(x.id, x));
          return Array.from(m.values());
        });
      }
    } catch (err) {
      console.warn('Operational claims financial refresh notice:', err);
    }
  }, [accessScope, entitlement.claimsEnabled]);

  const loadHistoricalFinancials = useCallback(
    async (params?: { startMonthKey?: string; endMonthKey?: string; force?: boolean }) => {
      if (!accessScope || !entitlement.claimsEnabled) return;
      const monthTag =
        params?.startMonthKey && params?.endMonthKey && params.startMonthKey === params.endMonthKey
          ? params.startMonthKey
          : `${params?.startMonthKey || 'ALL'}..${params?.endMonthKey || 'ALL'}`;
      const targetKey = buildHistoricalRangeKey(monthTag);
      if (!params?.force && (loadedHistoricalKey === targetKey || loadedHistoricalKey === buildHistoricalRangeKey('ALL..ALL'))) {
        return;
      }

      historicalAbortRef.current?.abort();
      const controller = new AbortController();
      historicalAbortRef.current = controller;
      const seq = ++historicalSeqRef.current;

      setIsLoadingHistoricalFinancials(true);
      setHistoricalFinancialsError(null);

      try {
        const startDate = params?.startMonthKey ? `${params.startMonthKey}-01` : undefined;
        const endDate = params?.endMonthKey ? `${params.endMonthKey}-31` : undefined;
        const [histClaims, histAdvances, histPayments, histRuns] = await Promise.all([
          claimsDbService.getClaims(accessScope, {
            startMonthKey: params?.startMonthKey,
            endMonthKey: params?.endMonthKey,
            throwOnError: true,
            signal: controller.signal,
          }),
          claimsDbService.getAdvances(accessScope, {
            startDate,
            endDate,
            throwOnError: true,
            signal: controller.signal,
          }),
          claimsDbService.getPayments(accessScope, {
            startMonthKey: params?.startMonthKey,
            endMonthKey: params?.endMonthKey,
            throwOnError: true,
            signal: controller.signal,
          }),
          claimsDbService.getSiteAllowanceRuns(accessScope, {
            startMonthKey: params?.startMonthKey,
            endMonthKey: params?.endMonthKey,
            throwOnError: true,
            signal: controller.signal,
          }),
        ]);
        if (controller.signal.aborted || seq !== historicalSeqRef.current) return;

        const merge = <T extends { id: string }>(prev: T[], next: T[]) => {
          const m = new Map<string, T>();
          prev.forEach((x) => m.set(x.id, x));
          next.forEach((x) => m.set(x.id, x));
          return Array.from(m.values());
        };
        setClaims((prev) => merge(prev, histClaims));
        setAdvances((prev) => merge(prev, histAdvances));
        setPayments((prev) => merge(prev, histPayments));
        setSiteAllowanceRuns((prev) => merge(prev, histRuns));
        setLoadedHistoricalKey(targetKey);
        setIsLoadingHistoricalFinancials(false);
        setHistoricalFinancialsError(null);
      } catch (err: any) {
        if (controller.signal.aborted || err?.name === 'AbortError' || seq !== historicalSeqRef.current) {
          return;
        }
        setIsLoadingHistoricalFinancials(false);
        setHistoricalFinancialsError(
          err?.message || 'Unable to load historical claims & financial records. Please retry.'
        );
      }
    },
    [accessScope, entitlement.claimsEnabled, buildHistoricalRangeKey, loadedHistoricalKey]
  );

  const ensureHistoricalFinancialsForMonth = useCallback(
    async (monthKey: string) => {
      const normalized = monthKey && monthKey !== 'All' ? monthKey : 'All';
      setRequestedHistoricalMonthKey(normalized);
      if (!accessScope || !entitlement.claimsEnabled) return;
      const recentCutoff = getRecentClaimsMonthKey(3);
      if (normalized !== 'All' && normalized >= recentCutoff) {
        historicalAbortRef.current?.abort();
        setIsLoadingHistoricalFinancials(false);
        setHistoricalFinancialsError(null);
        return;
      }
      if (normalized === 'All') {
        await loadHistoricalFinancials();
      } else {
        await loadHistoricalFinancials({ startMonthKey: normalized, endMonthKey: normalized });
      }
    },
    [accessScope, entitlement.claimsEnabled, loadHistoricalFinancials]
  );

  const retryHistoricalFinancials = useCallback(async () => {
    if (requestedHistoricalMonthKey === 'All') {
      await loadHistoricalFinancials({ force: true });
    } else {
      await loadHistoricalFinancials({
        startMonthKey: requestedHistoricalMonthKey,
        endMonthKey: requestedHistoricalMonthKey,
        force: true,
      });
    }
  }, [requestedHistoricalMonthKey, loadHistoricalFinancials]);

  useEffect(() => {
    if (!isAuthenticated || !user?.companyId || !user?.employeeId) {
      purgeLegacyClaimsLocalCache();
      setEntitlement(buildDefaultEntitlement(DEFAULT_COMPANY_ID));
      setClaimsSettings(buildDefaultClaimsSettings(DEFAULT_COMPANY_ID));
      clearClaimsState();
      setIsLoadingClaims(false);
      return;
    }

    let cancelled = false;
    const unsubEntitlement = claimsDbService.subscribeToCompanyEntitlement(companyId, (ent) => {
      if (cancelled) return;
      setEntitlement(ent);
      if (!ent.claimsEnabled) {
        setClaimsSettings(buildDefaultClaimsSettings(companyId));
        clearClaimsState();
        setIsLoadingClaims(false);
      }
    });

    return () => {
      cancelled = true;
      unsubEntitlement();
    };
  }, [companyId, isAuthenticated, user?.companyId, user?.employeeId, clearClaimsState]);

  // Attach claims_settings & bounded active Claims listeners; hydrate operational Advances, Payments & Site Allowance via bounded getDocs
  useEffect(() => {
    if (!accessScope || !entitlement.claimsEnabled) {
      clearClaimsState();
      setClaimsLoadError(null);
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    let pendingHydration = 3; // settings listener + active claims listener + operational financial getDocs
    const markHydrated = () => {
      if (cancelled) return;
      pendingHydration = Math.max(0, pendingHydration - 1);
      if (pendingHydration === 0) {
        setIsLoadingClaims(false);
      }
    };
    setClaimsLoadError(null);

    const unsubSettings = claimsDbService.subscribeToClaimsSettings(
      accessScope.companyId,
      (s) => {
        if (!cancelled) {
          setClaimsSettings(s);
          markHydrated();
        }
      }
    );
    const unsubClaims = claimsDbService.subscribeToClaims(
      accessScope,
      (c) => {
        if (!cancelled) {
          setClaims(c);
          markHydrated();
        }
      },
      {
        onError: (err) => {
          if (!cancelled) {
            setClaimsLoadError(err.message || 'Unable to sync active claims.');
          }
        },
      }
    );

    Promise.all([
      claimsDbService.getOperationalAdvances(accessScope, { signal: controller.signal, throwOnError: true }),
      claimsDbService.getOperationalPayments(accessScope, { signal: controller.signal, throwOnError: true }),
      claimsDbService.getOperationalSiteAllowanceRuns(accessScope, { signal: controller.signal, throwOnError: true }),
    ])
      .then(([loadedAdvances, loadedPayments, loadedRuns]) => {
        if (cancelled || controller.signal.aborted) return;
        setAdvances(loadedAdvances);
        setPayments(loadedPayments);
        setSiteAllowanceRuns(loadedRuns);
        markHydrated();
      })
      .catch((err: any) => {
        if (cancelled || controller.signal.aborted || err?.name === 'AbortError') return;
        setClaimsLoadError(err?.message || 'Unable to load operational claims financial records.');
        markHydrated();
      });

    return () => {
      cancelled = true;
      controller.abort();
      unsubSettings();
      unsubClaims();
    };
  }, [accessScope, entitlement.claimsEnabled, clearClaimsState]);

  // Automatically merge any new custom employee designations into designationCaps view
  const enrichedSettings = useMemo<CompanyClaimsSettings>(() => {
    const existingDesignations = new Set(
      claimsSettings.designationCaps.map((d) => d.designation.toLowerCase())
    );
    const customDesignations = employees
      .map((e) => (e.designation || '').trim())
      .filter((d) => d && !existingDesignations.has(d.toLowerCase()));

    if (customDesignations.length === 0) {
      return claimsSettings;
    }

    const extraCaps = buildDefaultDesignationCaps(customDesignations).filter(
      (c) => !existingDesignations.has(c.designation.toLowerCase())
    );

    return {
      ...claimsSettings,
      designationCaps: [...claimsSettings.designationCaps, ...extraCaps],
    };
  }, [claimsSettings, employees]);

  const updateClaimsSettings = async (partial: Partial<CompanyClaimsSettings>) => {
    if (!entitlement.claimsEnabled) {
      throw new Error('Claims module is disabled for this company.');
    }
    if (role !== 'admin') {
      throw new Error('Only Company Admins can modify Claims reimbursement settings.');
    }
    const merged: CompanyClaimsSettings = {
      ...enrichedSettings,
      ...partial,
      companyId,
      ownBikeRatePerKm: roundINR(partial.ownBikeRatePerKm ?? enrichedSettings.ownBikeRatePerKm),
      mealReceiptRequiredAbove: roundINR(
        partial.mealReceiptRequiredAbove ?? enrichedSettings.mealReceiptRequiredAbove
      ),
      submissionDeadlineDay: Math.min(
        28,
        Math.max(1, Number(partial.submissionDeadlineDay ?? enrichedSettings.submissionDeadlineDay))
      ),
      advanceSettlementMaxDays: Math.min(
        30,
        Math.max(1, Number(partial.advanceSettlementMaxDays ?? enrichedSettings.advanceSettlementMaxDays))
      ),
      updatedAt: new Date().toISOString(),
      updatedBy: `${user?.name || 'HR Administrator'} (${user?.employeeId || 'ADMIN'})`,
    };
    const synced = syncClaimsSettingsMoneyFields(merged);
    const res = await updateClaimsSettingsApi(
      synced,
      generateClientIdempotencyKey('settings')
    );
    setClaimsSettings(res.settings || synced);
    addNotification(
      'Claims Rules Saved',
      'Company-level reimbursement policies, caps, and employee site allowance rates verified and saved.',
      'system'
    );
  };

  const getClaimRevisions = async (claimId: string): Promise<ClaimRevision[]> => {
    if (!accessScope || !entitlement.claimsEnabled) return [];
    return claimsDbService.getClaimRevisions(accessScope, claimId);
  };

  const getClaimAuditLogs = async (claimId: string): Promise<ClaimAuditLog[]> => {
    if (!accessScope || !entitlement.claimsEnabled) return [];
    return claimsDbService.getClaimAuditLogs(accessScope, claimId);
  };

  const buildClaimFromVisits = (
    claimMonthKey: string,
    visits: SiteVisit[],
    existing?: MonthlyClaim
  ): { claim: MonthlyClaim; errors: string[] } => {
    const empId = user?.employeeId || 'UNKNOWN';
    const claimId = `${companyId}_${empId}_${claimMonthKey}`;
    const ist = getIstNowParts();
    const [yStr, mStr] = claimMonthKey.split('-');
    const claimYear = parseInt(yStr, 10) || ist.year;
    const claimMonth = parseInt(mStr, 10) || ist.month;
    const designation = user?.designation || 'Calibration Engineer';

    const evaluated = evaluateClaimRulesAndTotals(
      visits,
      designation,
      enrichedSettings,
      existing?.siteAllowance
    );
    const nowIso = new Date().toISOString();

    // Immutable manager linkage from Phase 1 user.managerEmployeeId (never display-name matching)
    const managerEmployeeId = user?.managerEmployeeId || existing?.managerEmployeeId;
    const matchedMgr = managerEmployeeId
      ? employees.find((e) => e.employeeId.toLowerCase() === managerEmployeeId.toLowerCase())
      : undefined;

    const claim: MonthlyClaim = {
      id: claimId,
      companyId,
      employeeId: empId,
      employeeName: user?.name || empId,
      department: user?.department || 'General',
      designation,
      managerName: matchedMgr?.fullName || user?.manager || existing?.managerName,
      managerEmployeeId,
      claimYear,
      claimMonth,
      claimMonthKey,
      status: existing?.status || 'Draft',
      currentVersion: existing?.currentVersion || 0,
      visits: evaluated.visits,
      siteAllowance: existing?.siteAllowance ?? null,
      totalClaimed: evaluated.totalClaimed,
      totalClaimedPaise: evaluated.totalClaimedPaise,
      personalClaimed: evaluated.personalClaimed,
      personalClaimedPaise: evaluated.personalClaimedPaise,
      advanceClaimed: evaluated.advanceClaimed,
      advanceClaimedPaise: evaluated.advanceClaimedPaise,
      totalApproved: existing?.totalApproved || 0,
      totalPaid: existing?.totalPaid || 0,
      outstandingPayable: existing?.outstandingPayable || 0,
      moneyPrecisionVersion: MONEY_PRECISION_VERSION,
      hasExcessClaims: evaluated.hasExcessClaims,
      isLateSubmission: existing?.isLateSubmission || false,
      lateExceptionId: existing?.lateExceptionId,
      managerDecision: existing?.managerDecision ?? null,
      adminDecision: existing?.adminDecision ?? null,
      submittedAt: existing?.submittedAt,
      createdAt: existing?.createdAt || nowIso,
      updatedAt: nowIso,
    };

    return { claim, errors: evaluated.validationErrors };
  };

  const submitInFlightRef = useRef<boolean>(false);

  const upsertLocalClaim = (savedClaim: MonthlyClaim) => {
    setClaims((prev) => {
      const idx = prev.findIndex((c) => c.id === savedClaim.id);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = savedClaim;
        return next;
      }
      return [savedClaim, ...prev];
    });
  };

  const upsertLocalAdvances = (updatedList?: SiteAdvance[]) => {
    if (!Array.isArray(updatedList) || updatedList.length === 0) return;
    setAdvances((prev) => {
      const byId = new Map(updatedList.map((a) => [a.id, a]));
      const merged = prev.map((a) => byId.get(a.id) || a);
      for (const item of updatedList) {
        if (!prev.some((p) => p.id === item.id)) {
          merged.unshift(item);
        }
      }
      return merged;
    });
  };

  const saveClaimDraft = async (
    claimMonthKey: string,
    visits: SiteVisit[]
  ): Promise<MonthlyClaim> => {
    if (!entitlement.claimsEnabled) {
      throw new Error('Claims module is disabled under HRMS Standard.');
    }
    if (submitInFlightRef.current) {
      throw new Error('A claim save/submission request is already in progress. Please wait.');
    }
    const empId = user?.employeeId || '';
    const existing = claims.find((c) => c.id === `${companyId}_${empId}_${claimMonthKey}`);
    if (existing && existing.status !== 'Draft' && existing.status !== 'Returned') {
      throw new Error(
        `This monthly claim is currently "${existing.status}" and locked against edits.`
      );
    }

    submitInFlightRef.current = true;
    try {
      const res = await submitClaimApi<{
        success: boolean;
        claim: MonthlyClaim;
        updatedAdvances?: SiteAdvance[];
      }>({
        action: 'draft',
        claimMonthKey,
        visits,
        idempotencyKey: generateClientIdempotencyKey('claim_draft'),
      });
      upsertLocalClaim(res.claim);
      upsertLocalAdvances(res.updatedAdvances);
      void refreshOperationalFinancials();
      addNotification(
        'Claim Draft Saved',
        `Draft for ${claimMonthKey} saved cleanly on the server.`,
        'system'
      );
      return res.claim;
    } finally {
      submitInFlightRef.current = false;
    }
  };

  const submitMonthlyClaim = async (
    claimMonthKey: string,
    visits: SiteVisit[]
  ): Promise<MonthlyClaim> => {
    if (!entitlement.claimsEnabled) {
      throw new Error('Claims module is disabled under HRMS Standard.');
    }
    if (submitInFlightRef.current) {
      throw new Error('A claim submission request is already in progress. Please wait.');
    }
    const empId = user?.employeeId || '';
    const existing = claims.find((c) => c.id === `${companyId}_${empId}_${claimMonthKey}`);
    if (existing && existing.status !== 'Draft' && existing.status !== 'Returned') {
      throw new Error(
        `Monthly claim for ${claimMonthKey} has already been submitted (${existing.status}).`
      );
    }
    const isResubmit = existing?.status === 'Returned';
    if (!isResubmit) {
      const deadlineCheck = checkSubmissionDeadline(claimMonthKey, empId, enrichedSettings);
      if (!deadlineCheck.canSubmit) {
        throw new Error(deadlineCheck.message);
      }
    }
    const { errors } = buildClaimFromVisits(claimMonthKey, visits, existing);
    if (errors.length > 0) {
      throw new Error(errors[0]);
    }

    submitInFlightRef.current = true;
    try {
      const res = await submitClaimApi<{
        success: boolean;
        claim: MonthlyClaim;
        updatedAdvances?: SiteAdvance[];
      }>({
        action: isResubmit ? 'resubmit' : 'submit',
        claimMonthKey,
        visits,
        idempotencyKey: generateClientIdempotencyKey(isResubmit ? 'claim_resubmit' : 'claim_submit'),
      });
      upsertLocalClaim(res.claim);
      upsertLocalAdvances(res.updatedAdvances);
      void refreshOperationalFinancials();
      addNotification(
        isResubmit ? 'Claim Resubmitted' : 'Monthly Claim Submitted',
        `${claimMonthKey} consolidated claim (${res.claim.currentVersion ? `v${res.claim.currentVersion}` : 'submitted'}) sent for review.`,
        'system'
      );
      return res.claim;
    } finally {
      submitInFlightRef.current = false;
    }
  };

  const reviewClaim: ClaimsContextType['reviewClaim'] = async (params) => {
    if (!entitlement.claimsEnabled) {
      throw new Error('Claims module is disabled under HRMS Standard.');
    }
    if (role !== 'manager' && role !== 'admin') {
      throw new Error('Only Managers and Company Admins can review claims.');
    }
    if (submitInFlightRef.current) {
      throw new Error('A claim review action is already in progress. Please wait.');
    }
    submitInFlightRef.current = true;
    try {
      const res = await reviewClaimApi<{
        success: boolean;
        claim: MonthlyClaim;
        updatedAdvances?: SiteAdvance[];
      }>({
        ...params,
        idempotencyKey: params.idempotencyKey || generateClientIdempotencyKey(`review_${params.action}`),
      });
      upsertLocalClaim(res.claim);
      upsertLocalAdvances(res.updatedAdvances);
      void refreshOperationalFinancials();
      addNotification(
        'Claim Review Recorded',
        `${res.claim.employeeName} (${res.claim.claimMonthKey}) updated to ${res.claim.status}.`,
        'system'
      );
      return res.claim;
    } finally {
      submitInFlightRef.current = false;
    }
  };

  const generateMonthlySiteAllowance: ClaimsContextType['generateMonthlySiteAllowance'] = async (
    params
  ) => {
    if (!entitlement.claimsEnabled) {
      throw new Error('Claims module is disabled under HRMS Standard.');
    }
    if (role !== 'admin') {
      throw new Error('Only Company Admins can generate monthly Site Allowance.');
    }
    if (submitInFlightRef.current) {
      throw new Error('Another claim operation is already in progress. Please wait.');
    }
    submitInFlightRef.current = true;
    try {
      const res = await siteAllowanceApi<{
        success: boolean;
        claim: MonthlyClaim;
        run: SiteAllowanceRun;
      }>({
        action: 'generate',
        employeeId: params.employeeId,
        claimMonthKey: params.claimMonthKey,
        idempotencyKey: params.idempotencyKey || generateClientIdempotencyKey('sa_gen'),
      });
      upsertLocalClaim(res.claim);
      if (res.run) {
        setSiteAllowanceRuns((prev) => [
          res.run,
          ...prev.filter((r) => r.id !== res.run.id),
        ]);
      }
      void refreshOperationalFinancials();
      addNotification(
        'Site Allowance Generated',
        `${res.claim.employeeName} (${params.claimMonthKey}): ${res.claim.siteAllowance?.eligiblePresentDays || 0} onsite day(s).`,
        'system'
      );
      return { claim: res.claim, run: res.run };
    } finally {
      submitInFlightRef.current = false;
    }
  };

  const adjustOrRejectSiteAllowance: ClaimsContextType['adjustOrRejectSiteAllowance'] = async (
    params
  ) => {
    if (!entitlement.claimsEnabled) {
      throw new Error('Claims module is disabled under HRMS Standard.');
    }
    if (role !== 'admin') {
      throw new Error('Only Company Admins can adjust or reject Site Allowance.');
    }
    if (submitInFlightRef.current) {
      throw new Error('Another claim operation is already in progress. Please wait.');
    }
    submitInFlightRef.current = true;
    try {
      const res = await siteAllowanceApi<{ success: boolean; claim: MonthlyClaim }>({
        ...params,
        idempotencyKey: params.idempotencyKey || generateClientIdempotencyKey(`sa_${params.action}`),
      });
      upsertLocalClaim(res.claim);
      void refreshOperationalFinancials();
      addNotification(
        'Site Allowance Updated',
        `${res.claim.employeeName} (${res.claim.claimMonthKey}) allowance updated.`,
        'system'
      );
      return res.claim;
    } finally {
      submitInFlightRef.current = false;
    }
  };

  const manageAdvance: ClaimsContextType['manageAdvance'] = async (payload) => {
    if (!entitlement.claimsEnabled) {
      throw new Error('Claims module is disabled under HRMS Standard.');
    }
    if (role !== 'admin') {
      throw new Error('Only Company Admins can manage advances.');
    }
    if (submitInFlightRef.current) {
      throw new Error('Another advance/claim operation is already in progress. Please wait.');
    }
    submitInFlightRef.current = true;
    try {
      const res = await advanceActionApi<{
        success: boolean;
        advance: SiteAdvance;
        claim?: MonthlyClaim;
      }>({
        ...payload,
        idempotencyKey: payload.idempotencyKey || generateClientIdempotencyKey(`adv_${payload.action || 'op'}`),
      });
      setAdvances((prev) => [
        res.advance,
        ...prev.filter((a) => a.id !== res.advance.id),
      ]);
      if (res.claim) {
        upsertLocalClaim(res.claim);
      }
      void refreshOperationalFinancials();
      addNotification(
        'Advance Ledger Updated',
        `${res.advance.employeeName} (${res.advance.customerName}): ${res.advance.settlementStatus}`,
        'system'
      );
      return res.advance;
    } finally {
      submitInFlightRef.current = false;
    }
  };

  const recordClaimPayment: ClaimsContextType['recordClaimPayment'] = async (params) => {
    if (!entitlement.claimsEnabled) {
      throw new Error('Claims module is disabled under HRMS Standard.');
    }
    if (role !== 'admin') {
      throw new Error('Only Company Admins can record claim payments.');
    }
    if (submitInFlightRef.current) {
      throw new Error('Another payment operation is already in progress. Please wait.');
    }
    submitInFlightRef.current = true;
    try {
      const res = await recordClaimPaymentApi<{
        success: boolean;
        payment: ClaimPayment;
        claim: MonthlyClaim;
      }>({
        ...params,
        idempotencyKey: params.idempotencyKey || generateClientIdempotencyKey('pay'),
      });
      upsertLocalClaim(res.claim);
      setPayments((prev) => [res.payment, ...prev.filter((p) => p.id !== res.payment.id)]);
      void refreshOperationalFinancials();
      addNotification(
        res.claim.status === 'Paid' ? 'Claim Fully Paid' : 'Partial Payment Recorded',
        `${res.claim.employeeName} (${res.claim.claimMonthKey}): ${formatPaiseAsINR(getPaymentAmountPaise(res.payment))} via ${res.payment.paymentMode}`,
        'system'
      );
      return { payment: res.payment, claim: res.claim };
    } finally {
      submitInFlightRef.current = false;
    }
  };

  const moneyIntegrityWarnings = useMemo(
    () =>
      inspectClaimsDataIntegrity({
        settings: enrichedSettings,
        claims,
        advances,
        payments,
        siteAllowanceRuns,
      }),
    [enrichedSettings, claims, advances, payments, siteAllowanceRuns]
  );

  const isHistoricalFinancialsReady = useMemo(() => {
    if (!entitlement.claimsEnabled) return true;
    const recentCutoff = getRecentClaimsMonthKey(3);
    if (requestedHistoricalMonthKey !== 'All' && requestedHistoricalMonthKey >= recentCutoff) {
      return !isLoadingClaims;
    }
    const tag =
      requestedHistoricalMonthKey === 'All' ? 'ALL..ALL' : requestedHistoricalMonthKey;
    return (
      !isLoadingHistoricalFinancials &&
      !historicalFinancialsError &&
      (loadedHistoricalKey === buildHistoricalRangeKey(tag) ||
        loadedHistoricalKey === buildHistoricalRangeKey('ALL..ALL'))
    );
  }, [
    entitlement.claimsEnabled,
    requestedHistoricalMonthKey,
    isLoadingClaims,
    isLoadingHistoricalFinancials,
    historicalFinancialsError,
    loadedHistoricalKey,
    buildHistoricalRangeKey,
  ]);

  return (
    <ClaimsContext.Provider
      value={{
        companyId,
        entitlement,
        claimsEnabled: entitlement.claimsEnabled,
        isLoadingClaims,
        claimsSettings: enrichedSettings,
        claims,
        advances,
        payments,
        siteAllowanceRuns,
        moneyIntegrityWarnings,
        updateClaimsSettings,
        getClaimRevisions,
        getClaimAuditLogs,
        saveClaimDraft,
        submitMonthlyClaim,
        reviewClaim,
        generateMonthlySiteAllowance,
        adjustOrRejectSiteAllowance,
        manageAdvance,
        recordClaimPayment,
        refreshClaimsData: loadAll,
        claimsLoadError,
        loadHistoricalFinancials,
        ensureHistoricalFinancialsForMonth,
        retryHistoricalFinancials,
        isLoadingHistoricalFinancials,
        historicalFinancialsError,
        isHistoricalFinancialsReady,
      }}
    >
      {children}
    </ClaimsContext.Provider>
  );
};

export const useClaims = () => {
  const ctx = useContext(ClaimsContext);
  if (!ctx) {
    throw new Error('useClaims must be used within a ClaimsProvider');
  }
  return ctx;
};
