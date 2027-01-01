import {
  EmployeeLeaveBalanceBreakdown,
  LeaveLedgerEntry,
  LeaveMigrationRunManifest,
} from '../types';
import { reconcileLeaveCategoryBalance } from './leavePolicyEngine';

export interface LegacyEmployeeBalanceSnapshot {
  employeeId: string;
  balance: EmployeeLeaveBalanceBreakdown;
}

export interface OptionACutoverPlanItem {
  employeeId: string;
  categoryCode: 'CL' | 'SL' | 'EL';
  categoryName: string;
  priorAvailable: number;
  txId: string;
  ledgerEntry: LeaveLedgerEntry;
}

export interface LeaveMigrationDryRunReport {
  batchId: string;
  companyId: string;
  strategy: 'OPTION_A_CLEAN_CUTOVER';
  effectiveFrom: string;
  leaveYearKey: string;
  totalEmployeesScanned: number;
  items: OptionACutoverPlanItem[];
  skippedAlreadyMigratedTxIds: string[];
}

const LEGACY_CATEGORIES: Array<{
  field: 'casualLeave' | 'sickLeave' | 'earnedLeave';
  code: 'CL' | 'SL' | 'EL';
  name: string;
}> = [
  { field: 'casualLeave', code: 'CL', name: 'Casual Leave' },
  { field: 'sickLeave', code: 'SL', name: 'Sick Leave' },
  { field: 'earnedLeave', code: 'EL', name: 'Earned Leave' },
];

/**
 * Read-only Option A dry-run plan: lapses existing pre-policy CL/SL/EL available balances
 * via deterministic CUTOVER_${empId}_${catCode} entries without modifying Firestore or Comp Off.
 */
export function buildOptionACutoverDryRunPlan(params: {
  batchId: string;
  companyId: string;
  effectiveFrom: string;
  leaveYearKey: string;
  policyVersionId: string;
  actorId: string;
  createdAt: string;
  employeeBalances: LegacyEmployeeBalanceSnapshot[];
  existingLedgerTxIds?: Set<string>;
}): LeaveMigrationDryRunReport {
  const {
    batchId,
    companyId,
    effectiveFrom,
    leaveYearKey,
    policyVersionId,
    actorId,
    createdAt,
    employeeBalances,
    existingLedgerTxIds = new Set<string>(),
  } = params;

  const items: OptionACutoverPlanItem[] = [];
  const skippedAlreadyMigratedTxIds: string[] = [];

  for (const emp of employeeBalances) {
    for (const cat of LEGACY_CATEGORIES) {
      const priorAvailable = Math.max(0, Number(emp.balance?.[cat.field]?.available ?? 0));
      const txId = `CUTOVER_${emp.employeeId}_${cat.code}`;
      if (existingLedgerTxIds.has(txId)) {
        skippedAlreadyMigratedTxIds.push(txId);
        continue;
      }
      if (priorAvailable <= 0) continue;

      items.push({
        employeeId: emp.employeeId,
        categoryCode: cat.code,
        categoryName: cat.name,
        priorAvailable,
        txId,
        ledgerEntry: {
          id: txId,
          companyId,
          employeeId: emp.employeeId,
          categoryCode: cat.code,
          leaveYearKey,
          periodKey: effectiveFrom.slice(0, 7),
          txType: 'CUTOVER_LAPSE',
          daysDelta: -priorAvailable,
          batchId,
          policyVersionId,
          referenceId: batchId,
          reason: `Option A policy cutover effective ${effectiveFrom}`,
          actorId,
          createdAt,
        },
      });
    }
  }

  return {
    batchId,
    companyId,
    strategy: 'OPTION_A_CLEAN_CUTOVER',
    effectiveFrom,
    leaveYearKey,
    totalEmployeesScanned: employeeBalances.length,
    items,
    skippedAlreadyMigratedTxIds,
  };
}

export interface CompensatingRollbackEvaluation {
  canRollback: boolean;
  blockedReasons: string[];
  compensatingEntries: LeaveLedgerEntry[];
  skippedAlreadyReversedTxIds: string[];
  recalculatedBalances: Record<string, ReturnType<typeof reconcileLeaveCategoryBalance>>;
}

/**
 * Evaluates and builds idempotent compensating-transaction rollback entries for an employee's
 * migration transactions without deleting historical ledger entries or overwriting newer
 * legitimate post-cutover credits, usage, adjustments, or reservations.
 */
export function evaluateCompensatingRollbackForEmployee(params: {
  batchId: string;
  companyId: string;
  employeeId: string;
  manifest: LeaveMigrationRunManifest;
  allEmployeeLedgerEntries: LeaveLedgerEntry[];
  policyVersionId: string;
  actorId: string;
  rolledBackAt: string;
}): CompensatingRollbackEvaluation {
  const {
    batchId,
    companyId,
    employeeId,
    manifest,
    allEmployeeLedgerEntries,
    policyVersionId,
    actorId,
    rolledBackAt,
  } = params;

  const existingById = new Map(allEmployeeLedgerEntries.map((e) => [e.id, e]));
  const targetItems = manifest.affectedEmployees.filter((a) => a.employeeId === employeeId);
  const blockedReasons: string[] = [];
  const compensatingEntries: LeaveLedgerEntry[] = [];
  const skippedAlreadyReversedTxIds: string[] = [];

  for (const item of targetItems) {
    const orig = existingById.get(item.txId);
    if (!orig) {
      blockedReasons.push(`Original cutover transaction ${item.txId} not found in ledger.`);
      continue;
    }

    const rollbackTxId = `ROLLBACK_${orig.id}`;
    if (existingById.has(rollbackTxId)) {
      skippedAlreadyReversedTxIds.push(orig.id);
      continue;
    }

    // Check for post-cutover dependencies that cannot be safely auto-compensated
    const catEntries = allEmployeeLedgerEntries.filter((e) => e.categoryCode === item.categoryCode);
    const hasBlockingPostCutoverSettlement = catEntries.some(
      (e) =>
        (e.txType === 'APPROVED_SETTLEMENT' || e.txType === 'CARRY_FORWARD_OUT') &&
        e.createdAt >= orig.createdAt
    );
    if (hasBlockingPostCutoverSettlement) {
      blockedReasons.push(
        `${employeeId}/${item.categoryCode}: post-cutover settlement or carry-forward exists after ${orig.id}; explicit Admin reconciliation required.`
      );
      continue;
    }

    const compensatingDelta = -Number(orig.daysDelta || 0);
    const compTxType = compensatingDelta >= 0 ? 'ROLLBACK_CREDIT' : 'ROLLBACK_DEBIT';
    compensatingEntries.push({
      id: rollbackTxId,
      companyId,
      employeeId,
      categoryCode: orig.categoryCode,
      leaveYearKey: orig.leaveYearKey,
      periodKey: orig.periodKey,
      txType: compTxType,
      daysDelta: compensatingDelta,
      reversesTxId: orig.id,
      batchId,
      policyVersionId,
      referenceId: batchId,
      reason: `Compensating rollback for migration ${batchId} (${orig.id})`,
      actorId,
      createdAt: rolledBackAt,
    });
  }

  const simulatedLedger = [...allEmployeeLedgerEntries, ...compensatingEntries];
  const recalculatedBalances: Record<string, ReturnType<typeof reconcileLeaveCategoryBalance>> = {};
  const categoryCodes = Array.from(new Set(simulatedLedger.map((e) => e.categoryCode)));
  for (const code of categoryCodes) {
    const catEntries = simulatedLedger.filter((e) => e.categoryCode === code);
    const bal = reconcileLeaveCategoryBalance({
      categoryCode: code,
      categoryName: code,
      annualEntitlement: 0,
      entries: catEntries,
    });
    if (bal.available < 0) {
      blockedReasons.push(
        `${employeeId}/${code}: compensating rollback would result in negative available balance (${bal.available}).`
      );
    }
    recalculatedBalances[code] = bal;
  }

  return {
    canRollback: blockedReasons.length === 0,
    blockedReasons,
    compensatingEntries,
    skippedAlreadyReversedTxIds,
    recalculatedBalances,
  };
}
