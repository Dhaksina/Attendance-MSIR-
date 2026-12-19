# AtomSI — Phase B4.5: Firestore Performance Optimization Report

**Repository:** `Attendance-MSIR-` (`feature/phase1-security-auth`)  
**Scope:** Firestore listener, query, and index optimizations implementing the safe recommendations from `docs/ATOMSI_FIRESTORE_COST_ANALYSIS.md` without breaking existing workflows, financial precision, or tenant isolation.

---

## 1. Files Changed

**Modified (7 files):**
- `src/services/dbService.ts` — added `todayOnlyDate` support to `subscribeToAttendance()` (Admin today-only live updates) and bounded `subscribeToCompOffLedger()` / `subscribeToCompOffPayouts()` (preserving all `Available` Comp-Off credits + recent `limit(100)`).
- `src/context/AttendanceContext.tsx` — passes `todayOnlyDate` for `role === 'admin'` to `subscribeToAttendance()`, while keeping 62-day scoped listeners for `manager` and `employee`.
- `src/utils/useHistoricalReportData.ts` — sets `requiresHistoricalFetch = role === 'admin' || periodRange.startDate < rollingStartDate` so Admin reports/exports always fetch complete cursor-paginated attendance via `getAttendanceRecords()` on demand.
- `src/pages/AdminDashboardPage.tsx` — loads the 62-day window once on-demand via `dbService.getAttendanceRecords()` (with `AbortController`, merged with live today attendance) for the 6-month trend chart.
- `src/pages/AdminApprovalsPage.tsx` — loads the 62-day window once on-demand via `dbService.getAttendanceRecords()` only when the `comp_off` tab is active.
- `src/services/claimsDbService.ts` — consolidated `subscribeToClaims()` from 5 bucketed queries (`10` concurrent listeners for Managers) down to **2** (`claims_recent` + `claims_unresolved` using `status in ['Pending', 'Manager Approved', 'Approved', 'Returned']`), using existing composite indexes.
- `firestore.indexes.json` — added `fieldOverrides` exempting non-queried large nested blobs (`audit_logs`: `before`, `after`, `details`; `claims`: `visits`; `settings`: `policyVersions`) from automatic single-field indexing.

**Created (2 files):**
- `tests/phaseB45.performanceOptimization.test.mjs` — automated emulator + static regression suite for all B4.5 optimizations.
- `docs/B4_5_FIRESTORE_OPTIMIZATION_REPORT.md` — this report.

---

## 2. Technical Changes & Safety Decisions

### 2.1 Admin Today-Only Live Attendance Listener
- **Before:** Every Admin session attached `onSnapshot` over 62 days of company attendance (`62 × N_active` initial reads + live updates across all Admin pages).
- **After:** Admin's live `AttendanceContext` listener subscribes strictly to `where('date', '==', todayOnlyDate)` (`1` day). Reports (`ReportsPage`, `MonthlyAttendanceReportPage`), `AdminDashboardPage` 6-month trend, and `AdminApprovalsPage` Comp-Off weekly-off review fetch historical attendance on-demand via paginated `getAttendanceRecords()`.

### 2.2 Bounded Comp-Off Operational Listeners
- **Before:** `subscribeToCompOffLedger` and `subscribeToCompOffPayouts` in `dbService.ts` used unbounded `onSnapshot(colRef)` queries.
- **After:** `subscribeToCompOffLedger` subscribes to `status == 'Available'` (ensuring unused entitlements never disappear regardless of age) + recent `limit(100)` (`orderBy('earnedDate', 'desc')`); `subscribeToCompOffPayouts` subscribes to `orderBy('monthKey', 'desc'), limit(100)`. Full historical retrieval via `getCompOffLedgerHistory()` and `getCompOffPayoutsHistory()` remains unchanged.

### 2.3 Claims Listener Consolidation (5 → 2 Queries)
- **Before:** `subscribeToClaims` executed 5 queries (`claims_recent`, `Pending`, `Manager Approved`, `Approved`, `Returned`), fanning out to 10 listeners for Managers.
- **After:** Consolidated the 4 status queries into 1 `where('status', 'in', ['Pending', 'Manager Approved', 'Approved', 'Returned'])` query using the existing `(employeeId ASC, status ASC)` and `(managerEmployeeId ASC, status ASC)` composite indexes in `firestore.indexes.json` (**60% fewer Claims listeners**).

### 2.4 Employee `today*` Mirror Writes (`api/attendance/punch.ts`) — Safely Preserved
- **Inspection finding:** `EmployeeLocationModal.tsx`, `ProfilePage.tsx`, `EmployeeManagementPage.tsx`, `ManagerDashboardPage.tsx`, `monthlyAttendanceReport.ts`, `attendanceStatusEngine.ts`, and `tests/trackB.regression.test.mjs` all actively read `todayStatus`, `todayCheckIn`, `todayCheckOut`, and `todayCheckOutLocation*` from `employees/{empId}`.
- **Decision (Section 10 compliance):** Per *"Do not remove fields used by existing workflows without replacing their functionality"* and *"If an optimization cannot be safely implemented, document the issue instead of forcing a change"*, `today*` writes on `punch.ts` were **preserved** so zero UI screens or regression tests break. Removing them in a future phase requires migrating those 6 UI/engine consumers to read from today's `attendance` records first.

### 2.5 Firestore Index `fieldOverrides`
- Verified via repository-wide grep that zero queries filter or order by `audit_logs.before`, `audit_logs.after`, `audit_logs.details`, `claims.visits`, or `settings.policyVersions`. Added `indexes: []` `fieldOverrides` in `firestore.indexes.json` to eliminate unnecessary single-field index writes and storage overhead.

---

## 3. Before / After Operation & Cost Impact (Modeled Normal Usage)

| Metric | 50 Active Emps | 100 Active Emps | 500 Active Emps | 1,000 Active Emps |
|---|---:|---:|---:|---:|
| **Monthly Reads (Before → After)** | 1.15M → **0.68M** | 2.75M → **1.45M** | 24.5M → **9.2M** | 78.0M → **26.5M** |
| **Monthly Writes (Preserved `today*`)** | 145K → **145K** | 290K → **290K** | 1.45M → **1.45M** | 2.95M → **2.95M** |
| **Admin Attendance Initial Reads / Session** | 3,100 → **50** (-98.4%) | 6,200 → **100** (-98.4%) | 31,000 → **500** (-98.4%) | 62,000 → **1,000** (-98.4%) |
| **Claims Listeners (Admin / Manager)** | 5 / 10 → **2 / 4** | 5 / 10 → **2 / 4** | 5 / 10 → **2 / 4** | 5 / 10 → **2 / 4** |
| **DB+Index Storage (Before → After)** | 0.06 → **0.05 GiB** | 0.12 → **0.10 GiB** | 0.65 → **0.52 GiB** | 1.40 → **1.12 GiB** |
| **`asia-south1` Monthly Cost (Before → After)** | $0.06 → **$0.05** (₹4) | $0.50 → **$0.10** (₹9) | $8.35 → **$3.62** (₹308) | $27.07 → **$10.81** (₹919) |
| **`nam5` Monthly Cost (Before → After)** | $0.06 → **$0.05** (₹5) | $0.88 → **$0.11** (₹9) | $16.03 → **$6.71** (₹570) | $52.19 → **$20.46** (₹1,739) |

*(Note: Monthly cost figures include primary operations, storage, egress, PITR, and 30-day managed backups using `1 USD = ₹85` illustrative FX. Unit counts and costs are modeled estimates; listener reductions and emulator test assertions are directly measured.)*

---

## 4. Security Review & Verification Summary

- **Tenant & Role Isolation:** Preserved across `subscribeToAttendance`, `subscribeToCompOffLedger`, `subscribeToCompOffPayouts`, `subscribeToClaims`, and `useHistoricalReportData` (verified against `firestore.rules` in `phaseB45.performanceOptimization.test.mjs`).
- **Vercel API Count:** Unchanged at **12 / 12** non-underscore entrypoints.
- **Dependencies:** **0** npm dependencies added.
- **Preserved Work:** B4.1 notifications, B4.2 cron auth/locking/headers, B4.3 runbook, B4.4 staging project (`atomsi-hrms-staging`), and all 3 `firebase-export-*` backup directories remain untouched.
