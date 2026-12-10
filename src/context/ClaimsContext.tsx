import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useAuth } from './AuthContext';
import { useAttendance } from './AttendanceContext';
import { claimsDbService } from '../services/claimsDbService';
import {
  ClaimAuditLog,
  ClaimPayment,
  ClaimRevision,
  CompanyClaimsSettings,
  CompanyEntitlement,
  CompanyPackageType,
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
import { formatINR, roundINR } from '../utils/claimsCurrency';
import {
  checkSubmissionDeadline,
  evaluateClaimRulesAndTotals,
} from '../utils/claimsValidation';
import { isEmployeeAssignedToManager } from '../utils/managerScope';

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
  updatePackageEntitlement: (packageType: CompanyPackageType) => Promise<void>;
  updateClaimsSettings: (updated: Partial<CompanyClaimsSettings>) => Promise<void>;
  saveClaimDraft: (claimMonthKey: string, visits: SiteVisit[]) => Promise<MonthlyClaim>;
  submitMonthlyClaim: (claimMonthKey: string, visits: SiteVisit[]) => Promise<MonthlyClaim>;
  refreshClaimsData: () => Promise<void>;
}

const ClaimsContext = createContext<ClaimsContextType | undefined>(undefined);

export const ClaimsProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user, role } = useAuth();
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

  const loadAll = useCallback(async () => {
    try {
      const [ent, settings] = await Promise.all([
        claimsDbService.getCompanyEntitlement(companyId),
        claimsDbService.getClaimsSettings(companyId),
      ]);
      setEntitlement(ent);
      setClaimsSettings(settings);

      if (ent.claimsEnabled) {
        const [loadedClaims, loadedAdvances, loadedPayments, loadedRuns] = await Promise.all([
          claimsDbService.getClaims(companyId),
          claimsDbService.getAdvances(companyId),
          claimsDbService.getPayments(companyId),
          claimsDbService.getSiteAllowanceRuns(companyId),
        ]);
        setClaims(loadedClaims);
        setAdvances(loadedAdvances);
        setPayments(loadedPayments);
        setSiteAllowanceRuns(loadedRuns);
      } else {
        // When package is HRMS Standard, clear claims state to prevent data access
        setClaims([]);
        setAdvances([]);
        setPayments([]);
        setSiteAllowanceRuns([]);
      }
    } catch (err) {
      console.warn('Failed to initialize Claims module data:', err);
    } finally {
      setIsLoadingClaims(false);
    }
  }, [companyId]);

  useEffect(() => {
    void loadAll();

    const unsubEntitlement = claimsDbService.subscribeToCompanyEntitlement(companyId, (ent) => {
      setEntitlement(ent);
      if (!ent.claimsEnabled) {
        setClaims([]);
        setAdvances([]);
        setPayments([]);
        setSiteAllowanceRuns([]);
      }
    });

    const unsubSettings = claimsDbService.subscribeToClaimsSettings(companyId, (settings) => {
      setClaimsSettings(settings);
    });

    return () => {
      unsubEntitlement();
      unsubSettings();
    };
  }, [companyId, loadAll]);

  // Attach claims collection listeners only when entitlement is enabled
  useEffect(() => {
    if (!entitlement.claimsEnabled) return;

    let cancelled = false;
    Promise.all([
      claimsDbService.getClaims(companyId),
      claimsDbService.getAdvances(companyId),
      claimsDbService.getPayments(companyId),
      claimsDbService.getSiteAllowanceRuns(companyId),
    ]).then(([c, a, p, r]) => {
      if (cancelled) return;
      setClaims(c);
      setAdvances(a);
      setPayments(p);
      setSiteAllowanceRuns(r);
    });

    const unsubClaims = claimsDbService.subscribeToClaims(companyId, setClaims);
    const unsubAdvances = claimsDbService.subscribeToAdvances(companyId, setAdvances);
    const unsubPayments = claimsDbService.subscribeToPayments(companyId, setPayments);

    return () => {
      cancelled = true;
      unsubClaims();
      unsubAdvances();
      unsubPayments();
    };
  }, [companyId, entitlement.claimsEnabled]);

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

  const updatePackageEntitlement = async (packageType: CompanyPackageType) => {
    const updated: CompanyEntitlement = {
      ...entitlement,
      companyId,
      packageType,
      claimsEnabled: packageType === 'HRMS + Claims',
      updatedAt: new Date().toISOString(),
      updatedBy: `${user?.name || 'HR Administrator'} (${user?.employeeId || 'ADMIN'})`,
    };
    setEntitlement(updated);
    await claimsDbService.saveCompanyEntitlement(updated);

    addNotification(
      'Company Package Updated',
      packageType === 'HRMS + Claims'
        ? 'HRMS + Claims add-on enabled. Claims & Reimbursement is now active across Employee, Manager, and Admin portals.'
        : 'Switched to HRMS Standard. Claims & Reimbursement module has been hidden and locked.',
      'system'
    );
  };

  const updateClaimsSettings = async (partial: Partial<CompanyClaimsSettings>) => {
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
    setClaimsSettings(merged);
    await claimsDbService.saveClaimsSettings(merged);
    addNotification(
      'Claims Rules Saved',
      'Company-level reimbursement policies, caps, and employee site allowance rates synced to Firestore.',
      'system'
    );
  };

  const buildClaimFromVisits = (
    claimMonthKey: string,
    visits: SiteVisit[],
    existing?: MonthlyClaim
  ): { claim: MonthlyClaim; errors: string[] } => {
    const empId = user?.employeeId || 'UNKNOWN';
    const claimId = `${companyId}_${empId}_${claimMonthKey}`;
    const [yStr, mStr] = claimMonthKey.split('-');
    const claimYear = parseInt(yStr, 10) || new Date().getFullYear();
    const claimMonth = parseInt(mStr, 10) || new Date().getMonth() + 1;
    const designation = user?.designation || 'Calibration Engineer';

    const evaluated = evaluateClaimRulesAndTotals(visits, designation, enrichedSettings);
    const nowIso = new Date().toISOString();

    const matchedMgr = employees.find((e) =>
      e.isManager && user?.manager && isEmployeeAssignedToManager(user.manager, e.fullName)
    );

    const claim: MonthlyClaim = {
      id: claimId,
      companyId,
      employeeId: empId,
      employeeName: user?.name || empId,
      department: user?.department || 'General',
      designation,
      managerName: user?.manager || existing?.managerName,
      managerEmployeeId: matchedMgr?.employeeId || existing?.managerEmployeeId,
      claimYear,
      claimMonth,
      claimMonthKey,
      status: existing?.status || 'Draft',
      currentVersion: existing?.currentVersion || 0,
      visits: evaluated.visits,
      siteAllowance: existing?.siteAllowance ?? null,
      totalClaimed: evaluated.totalClaimed,
      personalClaimed: evaluated.personalClaimed,
      advanceClaimed: evaluated.advanceClaimed,
      totalApproved: existing?.totalApproved || 0,
      totalPaid: existing?.totalPaid || 0,
      outstandingPayable: existing?.outstandingPayable || 0,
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

  const upsertLocalClaim = (updatedClaim: MonthlyClaim) => {
    setClaims((prev) => {
      const idx = prev.findIndex((c) => c.id === updatedClaim.id);
      if (idx !== -1) {
        const next = [...prev];
        next[idx] = updatedClaim;
        return next;
      }
      return [updatedClaim, ...prev];
    });
  };

  const saveClaimDraft = async (
    claimMonthKey: string,
    visits: SiteVisit[]
  ): Promise<MonthlyClaim> => {
    if (!entitlement.claimsEnabled) {
      throw new Error('Claims module is disabled under HRMS Standard.');
    }
    const empId = user?.employeeId || '';
    const claimId = `${companyId}_${empId}_${claimMonthKey}`;
    const existing = claims.find((c) => c.id === claimId);

    if (existing && existing.status !== 'Draft' && existing.status !== 'Returned') {
      throw new Error(
        `This monthly claim is currently "${existing.status}" and locked against edits.`
      );
    }

    const { claim } = buildClaimFromVisits(claimMonthKey, visits, existing);
    claim.status = existing?.status === 'Returned' ? 'Returned' : 'Draft';

    upsertLocalClaim(claim);
    await claimsDbService.saveClaim(claim);

    if (!existing) {
      const log: ClaimAuditLog = {
        id: `AUD-${Date.now()}`,
        companyId,
        claimId: claim.id,
        actorId: empId,
        actorName: user?.name || empId,
        actorRole: role === 'manager' ? 'manager' : 'employee',
        action: 'Claim Draft Created',
        updatedValue: `Total ${formatINR(claim.totalClaimed)} across ${claim.visits.length} visit(s)`,
        timestamp: new Date().toISOString(),
      };
      await claimsDbService.appendAuditLog(log);
    }

    addNotification(
      'Claim Draft Saved',
      `Monthly claim draft for ${claimMonthKey} (${formatINR(claim.totalClaimed)}) saved.`,
      'system'
    );
    return claim;
  };

  const submitMonthlyClaim = async (
    claimMonthKey: string,
    visits: SiteVisit[]
  ): Promise<MonthlyClaim> => {
    if (!entitlement.claimsEnabled) {
      throw new Error('Claims module is disabled under HRMS Standard.');
    }
    const empId = user?.employeeId || '';
    const claimId = `${companyId}_${empId}_${claimMonthKey}`;
    const existing = claims.find((c) => c.id === claimId);

    if (existing && existing.status !== 'Draft' && existing.status !== 'Returned') {
      throw new Error(
        `Monthly claim for ${claimMonthKey} has already been submitted (${existing.status}). It cannot be edited unless returned for correction.`
      );
    }

    const deadlineCheck = checkSubmissionDeadline(claimMonthKey, empId, enrichedSettings);
    if (!deadlineCheck.canSubmit) {
      throw new Error(deadlineCheck.message);
    }

    const { claim, errors } = buildClaimFromVisits(claimMonthKey, visits, existing);
    if (errors.length > 0) {
      throw new Error(errors[0]);
    }

    const isResubmission = existing?.status === 'Returned';
    const nextVersion = (existing?.currentVersion || 0) + 1;
    const nowIso = new Date().toISOString();

    // Managers cannot self-approve, so their own claims go straight to Pending Admin Review
    const nextStatus = role === 'manager' ? 'Pending Admin Review' : 'Submitted';

    const finalClaim: MonthlyClaim = {
      ...claim,
      status: nextStatus,
      currentVersion: nextVersion,
      isLateSubmission: deadlineCheck.isLateSubmission,
      lateExceptionId: deadlineCheck.matchingException?.id,
      submittedAt: nowIso,
      updatedAt: nowIso,
    };

    upsertLocalClaim(finalClaim);
    await claimsDbService.saveClaim(finalClaim);

    const revision: ClaimRevision = {
      version: nextVersion,
      claimId: finalClaim.id,
      companyId,
      snapshot: finalClaim,
      actionType: isResubmission ? 'Resubmitted' : 'Submitted',
      actorId: empId,
      actorName: user?.name || empId,
      actorRole: role === 'manager' ? 'manager' : 'employee',
      comments: isResubmission
        ? 'Employee corrected and resubmitted claim.'
        : 'Employee submitted consolidated monthly claim.',
      createdAt: nowIso,
    };
    await claimsDbService.saveClaimRevision(revision);

    const log: ClaimAuditLog = {
      id: `AUD-${Date.now()}`,
      companyId,
      claimId: finalClaim.id,
      actorId: empId,
      actorName: user?.name || empId,
      actorRole: role === 'manager' ? 'manager' : 'employee',
      action: isResubmission ? 'Claim Resubmitted' : 'Claim Submitted',
      previousValue: existing ? `${existing.status} (v${existing.currentVersion})` : 'None',
      updatedValue: `${nextStatus} (v${nextVersion}) • ${formatINR(finalClaim.totalClaimed)}`,
      comments: deadlineCheck.isLateSubmission
        ? `Late exception authorized (${deadlineCheck.matchingException?.id})`
        : undefined,
      timestamp: nowIso,
    };
    await claimsDbService.appendAuditLog(log);

    addNotification(
      isResubmission ? 'Claim Resubmitted' : 'Monthly Claim Submitted',
      `Your ${claimMonthKey} claim (${formatINR(finalClaim.totalClaimed)}) has been submitted for ${
        role === 'manager' ? 'Admin final review' : 'Manager approval'
      }.`,
      'system'
    );

    return finalClaim;
  };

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
        updatePackageEntitlement,
        updateClaimsSettings,
        saveClaimDraft,
        submitMonthlyClaim,
        refreshClaimsData: loadAll,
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
