import {
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  setDoc,
} from 'firebase/firestore';
import { getFirestoreDb } from '../lib/firebase';
import {
  ClaimAuditLog,
  ClaimPayment,
  ClaimRevision,
  CompanyClaimsSettings,
  CompanyEntitlement,
  MonthlyClaim,
  SiteAdvance,
  SiteAllowanceRun,
} from '../types/claims';
import {
  buildDefaultClaimsSettings,
  buildDefaultEntitlement,
  DEFAULT_COMPANY_ID,
} from '../utils/claimsDefaults';

const sanitizeForFirestore = <T extends Record<string, any>>(obj: T): Record<string, any> => {
  const clean: Record<string, any> = {};
  Object.keys(obj).forEach((key) => {
    const val = obj[key];
    if (val !== undefined) {
      if (Array.isArray(val)) {
        clean[key] = val.map((item) =>
          item !== null && typeof item === 'object' && !(item instanceof Date)
            ? sanitizeForFirestore(item)
            : item
        );
      } else if (val !== null && typeof val === 'object' && !(val instanceof Date)) {
        clean[key] = sanitizeForFirestore(val);
      } else {
        clean[key] = val;
      }
    }
  });
  return clean;
};

const lsKey = (prefix: string, companyId: string) => `${prefix}_${companyId}`;

const readLocal = <T>(key: string, fallback: T): T => {
  try {
    const raw = localStorage.getItem(key);
    if (raw) return JSON.parse(raw) as T;
  } catch {}
  return fallback;
};

const writeLocal = (key: string, value: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
};

const safeSetDoc = async (
  ref: ReturnType<typeof doc>,
  data: Record<string, any>,
  merge: boolean = false
): Promise<void> => {
  try {
    const writePromise = merge ? setDoc(ref, data, { merge: true }) : setDoc(ref, data);
    const timeoutPromise = new Promise<void>((_, reject) =>
      setTimeout(() => reject(new Error('Firestore sync timeout (queued locally)')), 6000)
    );
    await Promise.race([writePromise, timeoutPromise]);
  } catch (err) {
    console.warn('Firestore write notice (cached locally):', err);
  }
};

export const claimsDbService = {
  // -------------------------------------------------------------
  // COMPANY ENTITLEMENT (HRMS Standard vs HRMS + Claims)
  // -------------------------------------------------------------
  async getCompanyEntitlement(
    companyId: string = DEFAULT_COMPANY_ID
  ): Promise<CompanyEntitlement> {
    const cacheKey = lsKey('msir_claims_entitlement', companyId);
    const firestore = getFirestoreDb();

    if (firestore) {
      try {
        const ref = doc(firestore, 'companies', companyId);
        const snap = await getDoc(ref);
        if (snap.exists()) {
          const data = snap.data() as CompanyEntitlement;
          writeLocal(cacheKey, data);
          return data;
        }
        // Seed initial entitlement doc if absent in Firestore
        const initial = buildDefaultEntitlement(companyId);
        await setDoc(ref, sanitizeForFirestore(initial), { merge: true });
        writeLocal(cacheKey, initial);
        return initial;
      } catch (err) {
        console.warn('Firestore getCompanyEntitlement notice:', err);
      }
    }

    return readLocal(cacheKey, buildDefaultEntitlement(companyId));
  },

  async saveCompanyEntitlement(entitlement: CompanyEntitlement): Promise<void> {
    const cacheKey = lsKey('msir_claims_entitlement', entitlement.companyId);
    writeLocal(cacheKey, entitlement);

    const firestore = getFirestoreDb();
    if (firestore) {
      await safeSetDoc(
        doc(firestore, 'companies', entitlement.companyId),
        sanitizeForFirestore(entitlement),
        true
      );
    }
  },

  subscribeToCompanyEntitlement(
    companyId: string,
    callback: (entitlement: CompanyEntitlement) => void
  ): () => void {
    const firestore = getFirestoreDb();
    if (!firestore) return () => {};
    try {
      return onSnapshot(
        doc(firestore, 'companies', companyId),
        (snap) => {
          if (snap.exists()) {
            const data = snap.data() as CompanyEntitlement;
            writeLocal(lsKey('msir_claims_entitlement', companyId), data);
            callback(data);
          }
        },
        (err) => console.warn('Firestore entitlement listener notice:', err)
      );
    } catch {
      return () => {};
    }
  },

  // -------------------------------------------------------------
  // COMPANY CLAIMS SETTINGS (companies/{companyId}/claims_settings/config)
  // -------------------------------------------------------------
  async getClaimsSettings(
    companyId: string = DEFAULT_COMPANY_ID
  ): Promise<CompanyClaimsSettings> {
    const cacheKey = lsKey('msir_claims_settings', companyId);
    const firestore = getFirestoreDb();

    if (firestore) {
      try {
        const ref = doc(firestore, 'companies', companyId, 'claims_settings', 'config');
        const snap = await getDoc(ref);
        if (snap.exists()) {
          const data = snap.data() as CompanyClaimsSettings;
          writeLocal(cacheKey, data);
          return data;
        }
        const initial = buildDefaultClaimsSettings(companyId);
        await setDoc(ref, sanitizeForFirestore(initial), { merge: true });
        writeLocal(cacheKey, initial);
        return initial;
      } catch (err) {
        console.warn('Firestore getClaimsSettings notice:', err);
      }
    }

    return readLocal(cacheKey, buildDefaultClaimsSettings(companyId));
  },

  async saveClaimsSettings(settings: CompanyClaimsSettings): Promise<void> {
    const cacheKey = lsKey('msir_claims_settings', settings.companyId);
    writeLocal(cacheKey, settings);

    const firestore = getFirestoreDb();
    if (firestore) {
      await safeSetDoc(
        doc(firestore, 'companies', settings.companyId, 'claims_settings', 'config'),
        sanitizeForFirestore(settings),
        true
      );
    }
  },

  subscribeToClaimsSettings(
    companyId: string,
    callback: (settings: CompanyClaimsSettings) => void
  ): () => void {
    const firestore = getFirestoreDb();
    if (!firestore) return () => {};
    try {
      return onSnapshot(
        doc(firestore, 'companies', companyId, 'claims_settings', 'config'),
        (snap) => {
          if (snap.exists()) {
            const data = snap.data() as CompanyClaimsSettings;
            writeLocal(lsKey('msir_claims_settings', companyId), data);
            callback(data);
          }
        },
        (err) => console.warn('Firestore claims_settings listener notice:', err)
      );
    } catch {
      return () => {};
    }
  },

  // -------------------------------------------------------------
  // CLAIMS, ADVANCES, PAYMENTS & SITE ALLOWANCE RUNS (Company-scoped)
  // -------------------------------------------------------------
  async getClaims(companyId: string): Promise<MonthlyClaim[]> {
    const cacheKey = lsKey('msir_claims_list', companyId);
    const firestore = getFirestoreDb();
    if (firestore) {
      try {
        const snap = await getDocs(collection(firestore, 'companies', companyId, 'claims'));
        const list = snap.docs.map((d) => d.data() as MonthlyClaim);
        writeLocal(cacheKey, list);
        return list;
      } catch (err) {
        console.warn('Firestore getClaims notice:', err);
      }
    }
    return readLocal<MonthlyClaim[]>(cacheKey, []);
  },

  async saveClaim(claim: MonthlyClaim): Promise<void> {
    const cacheKey = lsKey('msir_claims_list', claim.companyId);
    const current = readLocal<MonthlyClaim[]>(cacheKey, []);
    const idx = current.findIndex((c) => c.id === claim.id);
    if (idx !== -1) {
      current[idx] = claim;
    } else {
      current.unshift(claim);
    }
    writeLocal(cacheKey, current);

    const firestore = getFirestoreDb();
    if (firestore) {
      await safeSetDoc(
        doc(firestore, 'companies', claim.companyId, 'claims', claim.id),
        sanitizeForFirestore(claim),
        true
      );
    }
  },

  subscribeToClaims(
    companyId: string,
    callback: (claims: MonthlyClaim[]) => void
  ): () => void {
    const firestore = getFirestoreDb();
    if (!firestore) return () => {};
    try {
      return onSnapshot(
        collection(firestore, 'companies', companyId, 'claims'),
        (snap) => {
          const list = snap.docs.map((d) => d.data() as MonthlyClaim);
          writeLocal(lsKey('msir_claims_list', companyId), list);
          callback(list);
        },
        (err) => console.warn('Firestore claims listener notice:', err)
      );
    } catch {
      return () => {};
    }
  },

  async saveClaimRevision(revision: ClaimRevision): Promise<void> {
    const firestore = getFirestoreDb();
    if (firestore) {
      await safeSetDoc(
        doc(
          firestore,
          'companies',
          revision.companyId,
          'claims',
          revision.claimId,
          'revisions',
          `v${revision.version}`
        ),
        sanitizeForFirestore(revision)
      );
    }
  },

  async appendAuditLog(log: ClaimAuditLog): Promise<void> {
    const firestore = getFirestoreDb();
    if (firestore && log.claimId) {
      await safeSetDoc(
        doc(firestore, 'companies', log.companyId, 'claims', log.claimId, 'audit_logs', log.id),
        sanitizeForFirestore(log)
      );
    }
  },

  async getAdvances(companyId: string): Promise<SiteAdvance[]> {
    const cacheKey = lsKey('msir_claims_advances', companyId);
    const firestore = getFirestoreDb();
    if (firestore) {
      try {
        const snap = await getDocs(collection(firestore, 'companies', companyId, 'advances'));
        const list = snap.docs.map((d) => d.data() as SiteAdvance);
        writeLocal(cacheKey, list);
        return list;
      } catch (err) {
        console.warn('Firestore getAdvances notice:', err);
      }
    }
    return readLocal<SiteAdvance[]>(cacheKey, []);
  },

  subscribeToAdvances(
    companyId: string,
    callback: (advances: SiteAdvance[]) => void
  ): () => void {
    const firestore = getFirestoreDb();
    if (!firestore) return () => {};
    try {
      return onSnapshot(
        collection(firestore, 'companies', companyId, 'advances'),
        (snap) => {
          const list = snap.docs.map((d) => d.data() as SiteAdvance);
          writeLocal(lsKey('msir_claims_advances', companyId), list);
          callback(list);
        },
        (err) => console.warn('Firestore advances listener notice:', err)
      );
    } catch {
      return () => {};
    }
  },

  async getPayments(companyId: string): Promise<ClaimPayment[]> {
    const cacheKey = lsKey('msir_claims_payments', companyId);
    const firestore = getFirestoreDb();
    if (firestore) {
      try {
        const snap = await getDocs(collection(firestore, 'companies', companyId, 'claim_payments'));
        const list = snap.docs.map((d) => d.data() as ClaimPayment);
        writeLocal(cacheKey, list);
        return list;
      } catch (err) {
        console.warn('Firestore getPayments notice:', err);
      }
    }
    return readLocal<ClaimPayment[]>(cacheKey, []);
  },

  subscribeToPayments(
    companyId: string,
    callback: (payments: ClaimPayment[]) => void
  ): () => void {
    const firestore = getFirestoreDb();
    if (!firestore) return () => {};
    try {
      return onSnapshot(
        collection(firestore, 'companies', companyId, 'claim_payments'),
        (snap) => {
          const list = snap.docs.map((d) => d.data() as ClaimPayment);
          writeLocal(lsKey('msir_claims_payments', companyId), list);
          callback(list);
        },
        (err) => console.warn('Firestore claim_payments listener notice:', err)
      );
    } catch {
      return () => {};
    }
  },

  async getSiteAllowanceRuns(companyId: string): Promise<SiteAllowanceRun[]> {
    const cacheKey = lsKey('msir_site_allowance_runs', companyId);
    const firestore = getFirestoreDb();
    if (firestore) {
      try {
        const snap = await getDocs(
          collection(firestore, 'companies', companyId, 'site_allowance_runs')
        );
        const list = snap.docs.map((d) => d.data() as SiteAllowanceRun);
        writeLocal(cacheKey, list);
        return list;
      } catch (err) {
        console.warn('Firestore getSiteAllowanceRuns notice:', err);
      }
    }
    return readLocal<SiteAllowanceRun[]>(cacheKey, []);
  },
};
