import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useAuth } from './AuthContext';
import { useAttendance } from './AttendanceContext';
import { claimsDbService } from '../services/claimsDbService';
import {
  ClaimPayment,
  CompanyClaimsSettings,
  CompanyEntitlement,
  CompanyPackageType,
  MonthlyClaim,
  SiteAdvance,
  SiteAllowanceRun,
} from '../types/claims';
import {
  buildDefaultClaimsSettings,
  buildDefaultDesignationCaps,
  buildDefaultEntitlement,
  DEFAULT_COMPANY_ID,
} from '../utils/claimsDefaults';
import { roundINR } from '../utils/claimsCurrency';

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
  refreshClaimsData: () => Promise<void>;
}

const ClaimsContext = createContext<ClaimsContextType | undefined>(undefined);

export const ClaimsProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user } = useAuth();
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
