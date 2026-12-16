# Scalability Phase S1 – Complete Firestore Query & Performance Audit

**Audit Type:** Read-Only Architecture, Query, Listener, Index & Performance Audit (Verified)  
**Codebase:** MSIR HRMS (`/Users/dhaksinamoorthy/ATEN`)  
**Standards Applied:** Root `AGENTS.md` (including Section 17 – Audit Evidence, Read-Only Operations and Performance Measurement)

---

## 1. Executive Summary

A complete line-by-line inspection of `src/` and `api/` confirms that MSIR HRMS enforces strong tenant isolation (`companies/{companyId}/...`) and server-side authorization, while its client and cron read paths are currently unbounded for multi-tenant SaaS scale:

- **Unbounded client queries (`CRIT-01`, Confirmed):** Every collection read (`getDocs`) and realtime listener (`onSnapshot`) in `src/services/dbService.ts` and `src/services/claimsDbService.ts` loads full-collection or full-employee history without date bounds or `limit()`. Across `src/` and `api/`, the **only** bounded query is `get_absence_runs` in `api/attendance/_absenceProcessor.ts:513-514` (`.orderBy('executedAt', 'desc').limit(20)`).
- **2× Initial Read Amplification on Login (`CRIT-02`, Confirmed):** Both `AttendanceContext.tsx` (`L273–326`) and `ClaimsContext.tsx` (`L229–258`) execute full-collection `getDocs()` **and** immediately attach `onSnapshot()` listeners for the exact same collections, reading every document twice per login.
- **Exact Listener Counts Verified (Correction from Preliminary Report):**
  - Preliminary report stated `N/30` chunking for Manager Claims; actual code in `claimsDbService.ts:100,139` uses **`chunkIds(targetIds, 10)`** (`ceil((M)/10)` chunks, where `M = assignedEmployeeIds.length + 1`).
  - **Employee:** `7` active `onSnapshot` listeners on HRMS Standard (`6` in `AttendanceContext` + `1` company entitlement doc in `ClaimsContext`), or `12` on HRMS + Claims.
  - **Admin:** `7` active listeners on HRMS Standard (`6` full-collection + `1` entitlement), or `12` on HRMS + Claims.
  - **Manager:** `13` active listeners on HRMS Standard (`12` in `AttendanceContext` = `2` per collection across 6 collections + `1` entitlement), or **`14 + 4 × (ceil((assignedCount + 1) / 10) + 1)`** on HRMS + Claims (e.g., `26` listeners for a manager with 10 subordinates; `54` for 90 subordinates).
- **Confirmed Policy Hydration Defect (`MED-03`):** `AttendanceContext.loadInitial` (`L287–290`) only sets `{ holidays, weeklyOffDays }` and never calls `refreshAttendanceSettings()`, omitting `shiftStart`, `shiftEnd`, `gracePeriodMinutes`, `absenceProcessingDelayMinutes`, `attendanceGoLiveDate`, `attendanceCycleStartDay`, `timezone`, and `policyVersions` (including archived policy versions) on login.
- **No `firestore.indexes.json` (`HIGH-01`, Confirmed):** No index manifest exists in the repo.
- **Frontend Bundle (`MED-01`, Measured):** `npm run build` produces `1,687.50 kB` (`419.50 kB` gzip) JS across `1981` modules with all 16 pages statically imported in `src/App.tsx:10-25`.

---

## 2. Complete Firestore Query & Listener Inventory

### 2.1 Client SDK (`src/services/dbService.ts` & `src/services/claimsDbService.ts`)

| Call Site | Collection (`companies/{companyId}/...`) | Role Scope & Filters | Order / Limit | Bounded? | Growth & Read Behavior | Pagination / Fix Needed |
|---|---|---|---|---|---|---|
| `dbService.getEmployees` (`L109–138`), `subscribeToEmployees` (`L140–191`) | `employees` | Admin: all; Manager: `where('managerEmployeeId','==',id)` + self doc; Emp: self doc | None | **No** (Admin/Mgr) | Grows linearly with headcount (slow-changing) | Replace `onSnapshot` with paginated/cached `getDocs` or keep bounded active directory |
| `dbService.getAttendanceRecords` (`L193–218`), `subscribeToAttendance` (`L220–266`) | `attendance` | Admin: all; Manager: `employeeId` + `managerEmployeeId` (2 queries/listeners); Emp: `where('employeeId','==',id)` | None | **No** | **High growth:** `employees × ~300/yr`. Read **2×** on login | Default rolling window (e.g. current + prev cycle); on-demand date-range queries for reports |
| `dbService.getLeaveRequests` (`L268–293`), `subscribeToLeaveRequests` (`L295–341`) | `leave_requests` | Same 3-role split (`1` Admin, `2` Mgr, `1` Emp) | None | **No** | Moderate-high annual growth. Read **2×** on login | Default recent/pending window; on-demand paginated archive |
| `dbService.getLeaveBalances` (`L343–373`) | `leave_balances` | Admin: full `getDocs`; Mgr/Emp: `Promise.all(ids.map(getDoc))` | None | **No** (Admin) | 1 doc/employee; Manager fires `N+1` sequential `getDoc`s | Chunk or `getDocs` scoped; acceptable for `<500` staff |
| `dbService.getRegularizationRequests` (`L375–400`), `subscribeToRegularizations` (`L402–448`) | `regularization_requests` | Same 3-role split (`1` Admin, `2` Mgr, `1` Emp) | None | **No** | Moderate annual growth. Read **2×** on login | Default pending/recent window + paginated history |
| `dbService.getAttendanceSettings` (`L450–545`), `getArchivedAttendancePolicyVersions` (`L557–571`) | `settings` (`attendance` doc + `settings` col) | `getDoc` on `attendance`; `getDocs` on `settings` only if `hasArchivedPolicyVersions === true` | None | **Yes** (tiny config collection) | 1 doc + 1 doc/year when `>100` policy changes | Already lazy-loaded only when archived versions exist |
| `dbService.subscribeToCompOffLedger` (`L634–651`), `subscribeToCompOffPayouts` (`L653–671`) | `comp_off_ledger`, `comp_off_payouts` | Admin: all; Manager: 2 listeners (`employeeId` + `managerEmployeeId`); Emp: 1 listener | None | **No** | Annual growth per Sunday/weekly-off & payout | Convert to on-demand date-range `getDocs` or recent-year filter |
| `claimsDbService.fetchScopedCollection` (`L84–117`), `subscribeScopedCollection` (`L119–191`) | `claims`, `advances`, `claim_payments`, `site_allowance_runs` | Admin: full; Manager: `ceil((M)/10)` `in`-chunks + `managerEmployeeId`; Emp: `employeeId` | None | **No** | High growth on `claims` & `claim_payments`. Read **2×** on login | Remove duplicate `getDocs`; switch low-churn collections to bounded `getDocs` |
| `claimsDbService.getClaimRevisions` (`L389–398`), `getClaimAuditLogs` (`L400–409`) | `claims/{id}/revisions`, `claims/{id}/audit_logs` | On-demand when modal opens | None (sorted in JS) | **No** (small per-claim) | Typically `1–15` docs per claim | Safe on-demand; optional `limit(50)` |
| `claimsDbService.getCompanyEntitlement` (`L211–225`), `subscribeToCompanyEntitlement` (`L227–247`) | `companies/{companyId}` | Single doc read + listener | N/A | **Yes** (1 doc) | 1 doc per tenant | Keep (ensures immediate entitlement enforcement) |

*(Verified via `grep -rn "getDocs\|onSnapshot" src/`: zero `getDocs` or `onSnapshot` calls exist outside `dbService.ts` and `claimsDbService.ts`.)*

### 2.2 Backend Admin SDK (`api/**/*.ts`)

- **Point Reads (`doc.get()`, `tx.get()`):** `api/auth/login.ts`, `api/auth/change-password.ts`, `api/attendance/punch.ts`, `api/admin/employees.ts` (create/update/reset), `api/claims/submit.ts`, `api/claims/review.ts`, `api/claims/_payments.ts`, `api/claims/advances.ts` — all perform bounded single-document or small-batch reads inside transactions.
- **Unbounded Backend Collection Reads (`HIGH-02`):**
  - `api/attendance/_absenceProcessor.ts:221–226`: `employees.get()`, `leave_requests.where('status','==','Approved').get()`, `regularization_requests.where('status','==','Approved').get()` — leave and regularization queries scan all historical approved records across all years.
  - `api/attendance/_absenceProcessor.ts:451`: `db.collection('companies').get()` — sequential multi-company cron loop inside a single Vercel serverless invocation.
- **Bounded Backend Query:** `api/attendance/_absenceProcessor.ts:513–515` uses `.orderBy('executedAt', 'desc').limit(20)`.

---

## 3. Critical & High Findings Summary

- **CRIT-01 (Confirmed):** Unbounded full-collection `getDocs` and `onSnapshot` on `attendance`, `leave_requests`, `regularization_requests`, `comp_off_ledger`, `comp_off_payouts`, `claims`, `advances`, `claim_payments`, and `site_allowance_runs`.
- **CRIT-02 (Confirmed):** Duplicate `getDocs` + `onSnapshot` on login in both `AttendanceContext.tsx` and `ClaimsContext.tsx` causes **2× initial read amplification**. Cleanup functions (`unsub...` and `cancelled = true`) are properly returned in `useEffect` (`AttendanceContext.tsx:328–336`, `ClaimsContext.tsx:260–267`).
- **HIGH-01 (Confirmed):** Missing `firestore.indexes.json` in repo root.
- **HIGH-02 (Confirmed):** `_absenceProcessor.ts` scans all historical approved leaves/regularizations and loops over all companies sequentially inside Vercel's `12/12` serverless budget.
- **HIGH-03 (Confirmed & Corrected):** `claimsDbService.ts:100,139` chunks Manager employee IDs by **10** (not 30), producing `ceil((assignedCount + 1)/10) + 1` queries/listeners per Claims collection (`claims`, `advances`, `claim_payments`, `site_allowance_runs`).
- **MED-01 (Measured):** Single `1,687.50 kB` (`419.50 kB` gzip) JS bundle; `src/App.tsx` eagerly imports all 16 pages (including `MonthlyAttendanceReportPage.tsx` and `ReportsPage.tsx`, plus XLSX builders).
- **MED-02 (Confirmed):** Up to `12` listeners (Employee/Admin) or `14 + 4 × (ceil((M)/10)+1)` listeners (Manager) remain open continuously for low-churn collections.
- **MED-03 (Confirmed):** `AttendanceContext.loadInitial` (`L287–290`) omits `shiftStart`, `shiftEnd`, `gracePeriodMinutes`, `absenceProcessingDelayMinutes`, `attendanceGoLiveDate`, `attendanceCycleStartDay`, `timezone`, and `policyVersions` (populated only by `refreshAttendanceSettings()` which is never called on login). Also `AttendanceContext.tsx:342` uses `getIstDateString()` instead of company timezone for `todayRecord` punch sync.
- **LOW-01 (Confirmed):** Legacy unused `@supabase/supabase-js`, `src/lib/supabase.ts`, `supabase_schema.sql`, and `src/services/apiService.ts` remain in the repo.

---

## 4. Verified Proposed Firestore Composite Indexes (`firestore.indexes.json`)

| Collection (`companies/{companyId}/...`) | Index Fields | Status / Notes |
|---|---|---|
| `attendance` | `employeeId ASC, date DESC` | **Required** for bounded employee/report queries |
| `attendance` | `managerEmployeeId ASC, date DESC` | **Required** (added in verification) for Manager bounded team attendance |
| `leave_requests` | `employeeId ASC, fromDate DESC` | **Required** for bounded employee leave history |
| `leave_requests` | `managerEmployeeId ASC, status ASC, fromDate DESC` | **Required** for Manager leave approvals queue + archive |
| `leave_requests` | `status ASC, toDate ASC` | **Required** for `_absenceProcessor.ts` active-leave bound |
| `leave_requests` | `status ASC, fromDate DESC` | **Required** for Admin Approvals status-filtered pagination |
| `regularization_requests` | `employeeId ASC, date DESC` | **Required** for bounded employee regularizations |
| `regularization_requests` | `managerEmployeeId ASC, status ASC, date DESC` | **Required** for Manager regularization queue + archive |
| `regularization_requests` | `status ASC, date ASC` | **Required** for `_absenceProcessor.ts` exact-date lookup |
| `comp_off_ledger` | `employeeId ASC, date DESC` | **Required** for bounded employee Comp Off ledger |
| `comp_off_ledger` | `managerEmployeeId ASC, date DESC` | **Required** (added in verification) for Manager team Comp Off approvals |
| `claims` | `employeeId ASC, monthKey DESC` | **Required** for bounded employee claims |
| `claims` | `managerEmployeeId ASC, status ASC, monthKey DESC` | **Required** for Manager claims queue |
| `advances` | `employeeId ASC, status ASC, issueDate DESC` | **Required** for bounded employee advances |
| `advances` | `managerEmployeeId ASC, status ASC, issueDate DESC` | **Required** (added in verification) for Manager team advances |

*(Removed redundant `absence_processing_runs (executedAt DESC)` single-field index since Firestore auto-indexes single fields; deferred optional `attendance (date ASC, status ASC)` unless status-filtered date-range queries are introduced.)*

---

## 5. Historical Reporting, Multi-Tenant Security & Architecture Plan

1. **Historical Reporting Guarantee:**
   - Do **not** restrict reports to the previous month. Keep arbitrary user-selected historical date ranges in `ReportsPage.tsx` and `MonthlyAttendanceReportPage.tsx`.
   - When the user selects a historical `(year, month)` outside the preloaded rolling window, fetch `[periodStartDate, periodEndDate]` on demand from `attendance`, `leave_requests`, and `regularization_requests` (preserving `getAttendanceCycleRange()` and `resolvePolicyForDate()` with archived policy versions).
   - For large companies (`>200` staff), paginate employee directory / report rows in batches (e.g., 50–100 employees per page/export chunk).
2. **Multi-Tenant Security:**
   - Every proposed query stays strictly inside `companies/{companyId}/...` and preserves `employeeId` / `managerEmployeeId` filters matching `firestore.rules`. No security rules are weakened.
3. **Vercel 12-Function Budget:**
   - All backend optimizations (bounded `_absenceProcessor.ts` queries, batch/cursor cron pagination) fit inside the existing **12/12** serverless entrypoints.

---

## 6. Measured Facts vs. Scale Estimates (10, 50, 100, 500 Companies)

**Measured Facts:** `12/12` Vercel functions; `1,687.50 kB` (`419.50 kB` gzip) JS bundle across `1981` modules; `0` `firestore.indexes.json`; `1` bounded query (`limit(20)`); `7`–`26+` simultaneous `onSnapshot` listeners depending on role/team size/Claims entitlement.

**Estimated Daily Read Volume (Assumptions: 30 employees/company, 22 working days/month, 12 months accumulated history ≈ ~8,000 docs/company, ~30 logins/company/day):**

| Scale | Companies (~Staff) | Current (Unbounded + 2× Login Reads) | After Phase S2/S3 (60-Day Window + No 2× Reads) | Key Bottleneck if Unfixed |
|---|---|---|---|---|
| **10 Companies** | ~300 staff | ~480K reads/day (estimate) | ~45K–75K reads/day (estimate) | Exceeds Firestore free 50K reads/day once history grows |
| **50 Companies** | ~1,500 staff | ~2.4M reads/day (estimate) | ~225K–375K reads/day (estimate) | Unbounded `attendance` reads + `CRIT-02` 2× amplification |
| **100 Companies** | ~3,000 staff | ~4.8M reads/day (estimate) | ~450K–750K reads/day (estimate) | Sequential cron timeout + Manager `N/10` listener fan-out |
| **500 Companies** | ~15,000 staff | ~24M reads/day (estimate) | ~2.25M–3.75M reads/day (estimate) | Serverless cron timeout guaranteed without batched company cursors |

---

## 7. Phased Phase S2 Implementation Plan (Waiting for Approval)

1. **Stage S2.1 – Indexes & Policy Hydration Fix:** Add `firestore.indexes.json` and fix `AttendanceContext.loadInitial` to load full attendance settings + archived policy versions and use company timezone for `todayRecord` sync.
2. **Stage S2.2 – Eliminate 2× Login Reads & Bound Rolling Session Window:** Remove duplicate `getDocs` where `onSnapshot` is used; bound `attendance`, `leave_requests`, and `regularization_requests` listeners to an active rolling window (e.g., last 60 days + pending approvals).
3. **Stage S2.3 – On-Demand Historical Report Queries & Absence Processor Bounds:** Add date-range `dbService` loaders for `ReportsPage` / `MonthlyAttendanceReportPage` (supporting any historical month/cycle/archived policy), bound `leave_requests`/`regularization_requests` in `_absenceProcessor.ts`, and add regression tests in isolated emulators.
4. **Stage S3 (Future) – Claims Listener Reduction, Cron Batching & Vite Code Splitting:** Convert low-churn Claims listeners, add cursor batching for cron, lazy-load routes in `App.tsx`, and retire legacy `@supabase/supabase-js` / `apiService.ts`.

---

## 8. Unresolved Questions & Limitations
- Exact production Firestore read/latency telemetry is unavailable in this local read-only audit; scale numbers in Section 6 are transparent estimates based on the stated assumptions.
- Before deploying `firestore.indexes.json` in a future release phase, composite index build times on live `attendancemsir` data should be verified.
