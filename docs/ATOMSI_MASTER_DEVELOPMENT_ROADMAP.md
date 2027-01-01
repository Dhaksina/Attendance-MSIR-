# AtomSI — Master Development Roadmap & Phase Register

**Version:** 1.0
**Last Updated:** 01 January 2027
**Status:** FROZEN (Version 1.0 — 01 January 2027; Development vs. Production Readiness Tracked Separately)

---

## 1. Project Overview & Roadmap Governance

AtomSI (MSIR HRMS) is a multi-tenant HRMS platform built on React/Vite, Vercel Serverless APIs, and Firebase (Auth, Firestore, Storage).

### Roadmap Governance Principles
- **Engineering Constitution:** Governed by [AGENTS.md](../AGENTS.md). Security is enforced server-side (`requireVerifiedCaller`), tenant isolation is mandatory across all queries and rules, and business logic lives in single-source-of-truth modules.
- **Vercel Hosting Constraints:** Strict limits of **12/12 API entrypoints** and **2/2 cron jobs**; no new API entrypoints or cron jobs may be introduced without architectural consolidation.
- **Development vs. Production Separation:** Marking a phase `APPROVED / CLOSED` in this register confirms code, emulator tests, static checks, build, and independent audit sign-off only. It does **not** imply that production data migrations, Firestore rules/index deployments, or tenant cutovers have been executed.
- **No Unapproved Releases:** No commits, pushes, production deployments, Firestore rules/index deployments, or production data migrations occur without explicit user approval.

---

## 2. Master Phase Register

| Workstream / Phase | Scope Summary | Development Status | Production Readiness |
|---|---|---|---|
| **B5.2 Leave Policy Engine (Phases 2.1–4.5)** | Historical overall approval recorded; repository doc (`ATOMSI-GOV-4.3`) confirms baseline phases `2.1, 3, 4.1, 4.2`; sub-phases `4.4–4.5` & per-phase evidence: *To be reconciled* | **APPROVED / CLOSED (Historical Overall; per-sub-phase evidence: To be reconciled)** | Pending production cutover / verification *(To be reconciled)* |
| **Phase 4.3 — AtomSI Engineering Governance & Quality Framework** | Distinct mandatory governance gate (`ATOMSI-GOV-4.3`, [ATOMSI_ENGINEERING_GOVERNANCE_AND_QUALITY_FRAMEWORK.md](./ATOMSI_ENGINEERING_GOVERNANCE_AND_QUALITY_FRAMEWORK.md)) required before B5.2 Phase 5 | **REQUIRED GOVERNANCE GATE (Release-gate sign-off: PENDING)** | Mandatory pre-release governance gate (**PENDING**) |
| **B5.2 Phase 5** | Leave Applications & Approvals *(gated behind Phase 4.3)* | **PENDING** | Not started |
| **Attendance Policy Engine (Phases A–D)** | Versioned policy v2.1, shifts, overnight, breaks, OT, regularization, calendar/reports, DEF-1 to DEF-7 | **APPROVED / CLOSED** | Pending production cutover |
| **Attendance Policy Engine (Phase E2, Stages 1–3)** | Automatic absence processing (TZ, budget, half-day/pending leave, multi-shift rollup, notifications, recovery UI, S25 repair) | **APPROVED / CLOSED** | Pending production cutover |
| **L5-A / L5-B / L5-C** | Policy/payroll correctness, admin ops/exports, scheduler reliability, notifications, frontend parity | **APPROVED / CLOSED** | Pending production verification *(To be reconciled)* |
| **L5-D Stage 1** | Financial, payroll & cross-module integrity (`tests/phaseL5D_stage1.financialAndIntegrity.test.mjs`) | **APPROVED / CLOSED** | Pending deployment verification *(To be reconciled)* |
| **L5-D Stage 2 (`2A`, `2B-1`, `2B-2`, `2C`)** | Scalability, query optimisation, `managerEmployeeId` normalization & `leave_settlement_proposals` indexes (`tests/phaseL5D_stage2.scalabilityAndDebt.test.mjs`) | **APPROVED / CLOSED** | Pending index deployment & verification |
| **L5-D Stage 3** | *To be reconciled* (no `phaseL5D_stage3` record found in repository docs/tests) | **To be reconciled** | **To be reconciled** |
| **L5-D Stage 4 (Steps 1–6)** | Frontend UX, `ModalPortal` mobile stacking, `UserAvatar`, punch idempotency, self-approval parity, notifications (`tests/phaseL5D_stage4_step1..6*.test.mjs`) | **APPROVED / CLOSED** | Pending deployment verification *(To be reconciled)* |
| **PRH-1 (Stages 1–2)** | Policy Publishing & Active Shift Assignment Guard (concurrency fencing, `>500` pagination, `>50` future-version guard) | **APPROVED / CLOSED** | **BLOCKED ON PREREQUISITES** (backfill + index deployment pending) |
| **PRH-2 Stage 1** | Core Policy & Multi-Shift Correctness (Comp-Off v2.1 integration, per-shift evaluation, shift-specific punch auth, multi-shift half-day leave) | **APPROVED / CLOSED** | Pending deployment |
| **PRH-2 Stage 2** | Low-Severity Hardening & Tenant-Neutral Cleanup (`settings/attendance_migration` admin-only rule, Chromepet label removal, PRH-1 409 UX) | **APPROVED / CLOSED** | Pending rules & app deployment |
| **SaaS Governance (G4–G7)** | Remaining SaaS governance phases G4–G7 *(detailed scope: To be reconciled)* | **PENDING** | Not started |

---

## 3. Completed Workstreams (Development Verified)

### 3.1 B5.2 Leave Policy Engine (Phases 2.1–4.5)
- **Status:** `APPROVED / CLOSED` *(Historical Overall; per-sub-phase evidence: To be reconciled)*
- **Scope:** Historical overall approval recorded for Phases 2.1–4.5. Repository documentation (`ATOMSI-GOV-4.3`) explicitly confirms baseline phases **2.1, 3, 4.1, and 4.2**; individual sub-phase details for **4.4–4.5**, dates, and test counts are **To be reconciled** (not every sub-phase has been independently verified in this repository).

### 3.2 Attendance Policy Engine (Phases A–E2)
- **Status:** `APPROVED / CLOSED`
- **Scope:**
  - **Phases A–D:** Policy v2.1 schema, effective-dated versioning, shift assignments, overnight & multi-shift attendance, break deductions, overtime, regularization, geofence/location authorization, calendar/reports, and manual remediation **DEF-1 through DEF-7**.
  - **Phase E2 (Stages 1–3):** `companyYesterday`/`companyToday` cron evaluation, execution budget & checkpoint recovery, half-day/unpaid leave & pending request deferral, multi-shift rollup consistency, Admin failure notifications, Settings recovery controls (`Retry Failed` / `Resume Run`), and `phaseS25` test repair.

### 3.3 L5-D Remediation Workstream
- **Status:** Stages 1, 2, and 4 `APPROVED / CLOSED`; **Stage 3: To be reconciled**
- **Scope:**
  - **Stage 1:** Financial, payroll & cross-module integrity (auto-approved OT export, Comp Off payout reversal `409`, regularized net-minute/break/overnight fixes, sandwich leave validation, billing security; `tests/phaseL5D_stage1.financialAndIntegrity.test.mjs`).
  - **Stage 2 (`2A`, `2B-1`, `2B-2`, `2C`):** `managerEmployeeId` normalization & backfill, denormalized `managerEmployeeId` on `leave_settlement_proposals`, composite indexes, globally ordered Manager settlement query, and `scanPending` pagination (`tests/phaseL5D_stage2.scalabilityAndDebt.test.mjs`).
  - **Stage 3:** *To be reconciled* (no `phaseL5D_stage3` artifact or test record found in repository).
  - **Stage 4 (Steps 1–6):** `ModalPortal` mobile stacking, `UserAvatar` standardization, attendance punch idempotency & leave submit guard, self-approval UI parity across all 7 categories, silent error & legacy mock notification removal (`tests/phaseL5D_stage4_step1..6*.test.mjs`).

### 3.4 PRH-1 — Policy Publishing & Active Shift Assignment Guard
- **Status:** `APPROVED / CLOSED` (01 January 2027)
- **Delivered:**
  - Active/upcoming shift assignment protection in `publishAttendancePolicyVersion` (`limit(500)` `collectionGroup` pagination, `409 SHIFT_IN_USE_BY_ACTIVE_ASSIGNMENTS`, `409 SHIFT_CHANGE_CONFLICT`).
  - Transactional concurrency protection via `companies/{companyId}/settings/shift_assignments_meta` revision fencing (`409 SHIFT_ASSIGNMENT_CONFLICT`) and in-transaction `attendance_policy` pointer + future-version validation (`>50` future versions guard: `409 TOO_MANY_FUTURE_POLICY_VERSIONS`).
  - `COLLECTION_GROUP` composite index definition added to `firestore.indexes.json` (not deployed).
  - **Verification:** All 7 frozen scenarios verified; **23/23** regression tests passed; TypeScript, `oxlint`, `git diff --check`, and `npm run build` passed; independent concurrency/security audit: **0 findings**.

### 3.5 PRH-2 — Attendance Policy Engine Remaining Gaps
- **Status:** `APPROVED / CLOSED` (01 January 2027)
- **Stage 1 — Core Policy & Multi-Shift Correctness:**
  - Comp-Off effective-dated v2.1 policy integration in `api/attendance/comp-off.ts` (`DEFAULT_HOLIDAYS_SET` removed; legacy `settings/attendance` fallback preserved).
  - Per-shift attendance evaluation (`src/utils/attendanceStatusEngine.ts` + `src/utils/monthlyAttendanceReport.ts`) using `attendanceRecord.shiftId`, preserving `shifts` and `dayWorkingHourThresholds`, exposing `unmatchedShiftId` diagnostics, and forwarding `approvedHalfLeave` and `leavePolicy` from `resolveAggregatedDayAttendance` into `resolveMultiShiftDailyAttendance` (matching `syncMultiShiftCanonicalRollupInTx`).
  - Shift-specific punch & geofence authorization (`api/attendance/punch.ts`) for check-in, break, and check-out.
  - **Verification:** **23/23** regression tests passed; TypeScript, `oxlint`, `git diff --check`, and `npm run build` passed; independent audit: **0 findings**.
- **Stage 2 — Low-Severity Hardening & Tenant-Neutral Cleanup:**
  - Restricted `companies/{companyId}/settings/attendance_migration` Firestore reads to `isCompanyAdmin(companyId)` in `firestore.rules` (preserving active member access to other `/settings/{settingId}` docs).
  - Replaced Chromepet / MSIR fallback strings in `api/admin/employees.ts`, `src/components/common/BulkEmployeeUploadModal.tsx`, and `src/pages/ProfilePage.tsx`.
  - Added structured PRH-1 `409` conflict UX guidance in `src/utils/attendancePolicyV2.ts`, `src/pages/SettingsPage.tsx`, `src/components/settings/AttendancePolicyV2Editor.tsx`, and `src/components/employees/ShiftAssignmentsModal.tsx`.
  - **Verification:** **24/24** regression tests (including Firestore Rules emulator tests) passed; TypeScript, `oxlint`, `git diff --check`, and `npm run build` passed.

---

## 4. Pending Work & Mandatory Governance Gates

| Item | Description | Current Status | Notes |
|---|---|---|---|
| **Phase 4.3 — AtomSI Engineering Governance & Quality Framework** | Distinct mandatory governance gate ([ATOMSI_ENGINEERING_GOVERNANCE_AND_QUALITY_FRAMEWORK.md](./ATOMSI_ENGINEERING_GOVERNANCE_AND_QUALITY_FRAMEWORK.md), `ATOMSI-GOV-4.3`) required **before B5.2 Phase 5**; independent of SaaS Governance G4–G7 | **REQUIRED GOVERNANCE GATE (Release-gate sign-off: PENDING)** | Release-gate sign-off remains **PENDING** until explicitly verified and approved |
| **B5.2 Phase 5** | Leave Applications & Approvals *(must pass Phase 4.3 gate)* | **PENDING** | Detailed requirements/design: *To be reconciled* |
| **SaaS Governance G4–G7** | Remaining SaaS governance phases G4, G5, G6, and G7 *(separate from Phase 4.3)* | **PENDING** | Scope and sequencing: *To be reconciled* |
| **L5-D Stage 3** | Historical L5-D Stage 3 status and scope | **To be reconciled** | No repository record found |
| **Other Previously Identified Pending Phases** | Any prior pending items outside PRH-1/PRH-2 | **PENDING** | *To be reconciled* |

---

## 5. Production Prerequisites (Pending Execution)

> [!WARNING]
> **Development completion does not equal production readiness.** Each production prerequisite below is linked to its owning workstream and remains **PENDING** until explicitly executed and verified in production:

| Workstream | Required Production Action (Deployment / Backfill / Cutover) | Target Artifact / Function | Status |
|---|---|---|---|
| **PRH-1** | Execute and verify `effectiveToSortKey` backfill for all existing tenants so legacy `shift_assignments` documents include `effectiveToSortKey` | `runEffectiveToSortKeyBackfill` (`api/admin/_shiftAssignments.ts`) | **PENDING** |
| **PRH-1** | Deploy `shift_assignments` `COLLECTION_GROUP` composite index (`companyId ASC`, `effectiveToSortKey ASC`) | `firestore.indexes.json` | **PENDING** |
| **PRH-2 Stage 2** | Deploy updated Firestore Security Rules restricting `companies/{companyId}/settings/attendance_migration` reads to `isCompanyAdmin(companyId)` | `firestore.rules` | **PENDING** |
| **PRH-1 & PRH-2** | Deploy updated Vercel frontend & backend application build | `src/`, `api/` | **PENDING** |
| **L5-D Stage 2 (`2B-1`, `2B-2`)** | Deploy `leave_settlement_proposals` composite indexes and verify tenant `managerEmployeeId` backfills | `firestore.indexes.json`, `api/admin/_leaveSettlementEngine.ts` | **PENDING** *(status: To be reconciled)* |
| **Attendance Policy Engine (A–E2)** | Execute Attendance Policy v2.1 production cutover for MSIR and existing tenants (after verified restorable backup) | `migrateMsirAttendancePolicy` (`api/admin/_attendanceFoundation.ts`) | **PENDING** |

---

## 6. Approval & Sign-Off History

| Date | Phase / Milestone | Outcome | Notes |
|---|---|---|---|
| *Pre-2027-01-01* | B5.2 Leave Policy Engine (Phases 2.1–4.5) | **APPROVED / CLOSED (Historical Overall; per-sub-phase evidence: To be reconciled)** | Baseline `2.1, 3, 4.1, 4.2` confirmed in `ATOMSI-GOV-4.3`; `4.4–4.5` & per-phase evidence: *To be reconciled* |
| *Pre-2027-01-01* | Phase 4.3 — AtomSI Engineering Governance & Quality Framework | **REQUIRED GOVERNANCE GATE (Release-gate sign-off: PENDING)** | Framework document `ATOMSI-GOV-4.3` present; release-gate sign-off remains **PENDING** |
| *Pre-2027-01-01* | Attendance Policy Engine (Phases A–E2) & DEF-1–DEF-7 | **APPROVED / CLOSED** | Full workstream audit completed |
| *Pre-2027-01-01* | L5-A, L5-B, L5-C, L5-D (Stages 1, 2, 4) | **APPROVED / CLOSED** | Historical sign-off details: *To be reconciled* |
| *Pre-2027-01-01* | L5-D Stage 3 | **To be reconciled** | No `phaseL5D_stage3` record found in repository |
| `2027-01-01` | **PRH-1 (Stages 1–2)** | **APPROVED / CLOSED** | 23/23 tests passed; independent audit: 0 findings; production prerequisites pending |
| `2027-01-01` | **PRH-2 Stage 1** | **APPROVED / CLOSED** | 23/23 tests passed; independent audit: 0 findings |
| `2027-01-01` | **PRH-2 Stage 2** | **APPROVED / CLOSED** | 24/24 tests passed (incl. Firestore Rules emulator); build & checks passed |

---

## 7. Rules for Future Phase Execution

1. **Read-Only Assessment First:** Every new phase begins with a strictly read-only requirements and impact assessment before any code edits.
2. **Freeze & Approve Scope:** Implementation starts only after requirements and acceptance criteria are explicitly approved and frozen.
3. **Staged Execution:** Implement one approved stage at a time; do not start the next stage without explicit sign-off.
4. **Mandatory Verification Gate:** Every implementation stage must pass relevant Firebase Emulator suites, frontend & API TypeScript (`tsc --noEmit`, `tsc -p tsconfig.api.json --noEmit`), `oxlint`, `git diff --check`, `npm run build`, and an independent read-only security/correctness audit.
5. **Release Control:** Never commit, push, deploy rules/indexes, or run production migrations without explicit separate approval and a verified restorable backup.
