# AtomSI HRMS — Engineering Governance & Quality Framework

**Document ID:** `ATOMSI-GOV-4.3`
**Version:** `1.1` (Phase 4.3 Stage 2 Requirements Specification — Pending Formal Sign-Off)
**Date:** `01 January 2027`
**Repository:** `Attendance-MSIR-` (`/Users/dhaksinamoorthy/ATEN`)
**Baseline:** `main` + B5.2 Phases 2.1–4.5, Attendance Policy Engine Phases A–E2, L5-D, PRH-1, PRH-2 Stages 1–2, and Phase 4.3 Stage 2 verified remediations (Scopes A–C & S21 Option 2)
**Constitutional Authority:** Supplements [AGENTS.md](../AGENTS.md), [ATOMSI_MASTER_DEVELOPMENT_ROADMAP.md](./ATOMSI_MASTER_DEVELOPMENT_ROADMAP.md), and [PRODUCTION_DEPLOYMENT_AND_DR_RUNBOOK.md](./PRODUCTION_DEPLOYMENT_AND_DR_RUNBOOK.md).

> [!IMPORTANT]
> **Control Classification Standard:** Every section below explicitly separates:
> - **Existing Controls** — verified present in the repository today.
> - **Required Controls** — mandatory for current development and pre-production release sign-off.
> - **Future Controls** — planned operational/infrastructure controls (e.g., CI/CD automation, Vercel Pro, GCP PITR/alerting, Payroll module).

---

## 1. AI-Assisted Development Rules

### 1.1 Control Status
- **Existing Controls:**
  - Repository-wide engineering constitution in `AGENTS.md` (root-cause analysis, single source of truth, security by default, financial accuracy in integer paise, release/approval gates, and required completion reports).
  - Phase-gated delivery model proven across B3, B4, and B5.2 (Discovery Audit → Architecture Specification → Scoped Implementation → Independent Read-Only Audit → Targeted Fixes → Sign-Off).
- **Required Controls:**
  - **Strict Phase Scope Boundaries:** An AI agent must implement **only** the approved phase (e.g., Phase 4.1 UI only, Phase 4.2 scheduler UI only). Unrequested features (e.g., Attendance Policy Engine, Payroll, cutover execution) must never be started opportunistically.
  - **Human Review & Approval Checkpoints:**
    1. *Architecture/Design Approval* before writing schema, rules, or core engine code.
    2. *Read-Only Audit* after implementation of high-risk logic (security rules, cron/schedulers, cursors, financial/leave ledger writes) before sign-off.
    3. *Explicit User Approval* before any `git commit`, `git push`, PR merge, Vercel/Firebase deployment, or production data change.
  - **Evidence-Based Reporting:** Agents must report only directly observed file paths, line numbers, command outputs, and test counts. Blocked checks (e.g., unavailable Chrome DevTools) must be reported explicitly, never assumed or bypassed.
  - **Context & Baseline Preservation:** Never `git reset`, `git stash`, overwrite uncommitted prior-phase work, or modify preserved `firebase-export-*` backup directories.
- **Future Controls:**
  - Automated PR templates and CI policy checks enforcing phase-scope labels and checklist completion.

---

## 2. Security Governance

### 2.1 Authentication & Session Integrity
- **Existing Controls:**
  - Firebase Authentication with custom claims (`companyId`, `employeeId`, `role`, `authVersion`) verified server-side via `requireVerifiedCaller` and `requireSuperAdminCaller` in `api/_lib/firebaseAdmin.ts`.
  - Token revocation via `authVersion` comparison against the employee's Firestore document in both `firebaseAdmin.ts` and `firestore.rules` (`hasValidAuthVersion`).
  - Constant-time `CRON_SECRET` verification using SHA-256 + `crypto.timingSafeEqual` in `api/_lib/cronAuth.ts`.
- **Required Controls:**
  - Frontend UI hiding (`role === 'admin'`) is convenience only; every protected read/write must be enforced by backend Admin SDK verification or `firestore.rules`.
  - Never expose plaintext passwords, private keys, service-account JSON, or raw stack traces in API responses or logs.
- **Future Controls:**
  - Automated secret rotation schedule (`CRON_SECRET`, Firebase Admin keys) and MFA enforcement for Super Admin / Company Admin accounts.

### 2.2 Role-Based Authorization & Tenant Isolation
- **Existing Controls:**
  - Four canonical `UserRole` values (`'employee' | 'admin' | 'manager' | 'super_admin'`).
  - Tenant isolation: backend APIs derive `companyId` strictly from `caller.companyId` (verified token claims) and reject cross-company `companyId` parameters with HTTP `403`.
  - `firestore.rules` default-deny catch-all (`match /{document=**} { allow read, write: if false; }`), `isActiveMember(companyId)`, `isCompanyAdmin(companyId)`, `isAssignedManager(companyId, targetEmpId)`, and `allow write: if false;` on all server-managed collections (`leave_policy`, `versions`, `leave_balances`, `leave_ledger`, `leave_credit_runs`, `leave_settlement_proposals`, `leave_migration_runs`, `comp_off_ledger`, `comp_off_payouts`, `audit_logs`, `claims*`).
  - `storage.rules` enforces tenant-scoped object paths and size/content-type limits.
- **Required Controls:**
  - Every new collection or API route must include explicit role-matrix tests (`employee`, `manager` assigned vs unassigned, `admin`, `super_admin`, cross-tenant `admin`) in `tests/`.
  - Super Admin (`PLATFORM`) must never gain silent tenant write access to company HR/leave/payroll policies unless explicitly specified.
- **Future Controls:**
  - Automated periodic security-rules matrix sweep in CI on every PR touching `firestore.rules`, `storage.rules`, or `api/`.

### 2.3 HTTP Headers & Secrets Management
- **Existing Controls:**
  - `vercel.json` enforces `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy`, and `Content-Security-Policy`.
  - `.env` is gitignored; Firebase Admin credentials resolve from environment variables (`FIREBASE_SERVICE_ACCOUNT_JSON` or `FIREBASE_PROJECT_ID`/`CLIENT_EMAIL`/`PRIVATE_KEY`).
- **Required Controls:**
  - Never commit `.env*`, service account JSON, or emulator exports to Git.
  - Run `git diff --check` and inspect `git status --short` before every commit.

---

## 3. Data Privacy & Auditability

### 3.1 Control Status
- **Existing Controls:**
  - Append-only `companies/{companyId}/audit_logs` written transactionally (`appendAuditLogInTx`) for administrative, policy, leave-credit, and financial actions.
  - Tenant-scoped `notifications` subcollection (`recipientUid == request.auth.uid`) with self-read/mark-read-only rules.
  - No external email/SMS/WhatsApp transmission of employee PII is active in the current build.
- **Required Controls:**
  - **Sensitive Data Handling:** Employee salaries (`grossSalaryPaise`), bank/payment references, GPS coordinates, and medical/leave reasons must never be logged in `console.log`/`console.warn` or returned in unauthenticated endpoints (`/api/public/branding`).
  - **Access Control:** Employees may read only their own records; Managers only assigned subordinates; Company Admins only their own `companyId`.
- **Future Controls:**
  - Formal PII retention/anonymization policy for separated employees (`relievingDate` + statutory retention period) and encrypted/redacted log drains before production launch.

---

## 4. Testing Standards

### 4.1 Test Tiers & Environments
- **Existing Controls:**
  - **Unit & Engine Tests:** `node --test` + `jiti` across `tests/` (e.g., `leavePolicyEngine.ts`, `compOffHelpers.ts`, `attendanceStatusEngine.ts`, `money` integer-paise arithmetic).
  - **Isolated Emulator Integration & Security Rules Tests:** `npx firebase emulators:exec --only auth,firestore` using `firebase.ci.json` (or `firebase.isolated.json`) on ports `38080/39099` (completely isolated from the persistent manual-testing emulator on `28080/29099/29199`).
  - **GitHub Actions CI (`.github/workflows/ci.yml`):** Automatically runs on pull requests to `main` and pushes to `main` with least-privilege `contents: read` permissions:
    - `static-and-unit`: `git diff --check` against base PR branch (`origin/${github.base_ref}...HEAD`) or parent commit (`HEAD~1..HEAD`), `npx tsc --noEmit`, `npx tsc -p tsconfig.api.json --noEmit`, `npm run build`, `npx oxlint --quiet`, Vercel entrypoint (`<= 12`) and cron (`<= 2`) limits, and pure Node unit suites.
    - `emulator-suite`: Starts isolated Auth + Firestore + Storage Emulators (`firebase.ci.json`) and runs `phase1.security.test.mjs`, `phaseB1.storageManagement.test.mjs`, `phase1d2d`, `phaseB410`, `phaseB412`, `phaseB52_2`, and `phaseB52_3`.
- **Required Controls (Acceptance Criteria per Phase):**
  1. **Zero TypeScript errors** (`tsc --noEmit`) and clean production build (`npm run build`).
  2. **Zero new lint errors** (`oxlint`) and clean whitespace (`git diff --check`).
  3. **Domain Regression:** All existing Comp Off (`phaseB410`, `phaseB412`), Leave Architecture (`phaseB52_2`), and Leave Credit (`phaseB52_3`) tests must pass **100%** (0 failed, 0 skipped in isolated emulator runs) after the final edit.
  4. **Security & Isolation Tests:** Every new endpoint/collection must test unauthorized roles (`403`), cross-tenant access (`403`), and direct client Firestore write rejection (`403`).
  5. **Browser E2E Verification:** Desktop (`1280×900` / `1440px`) and mobile (`390×844`) walkthroughs against local preview (`http://localhost:4200`) when Chrome DevTools is available; if unavailable, explicitly document the block.
  6. **Documented Intentional Skips:** Intentional conditional skips must be explicitly documented with rationale; unexplained skips and failures are prohibited in release gates.
  7. **Manual GitHub Branch Protection Configuration Required (`main`):** Branch protection cannot be enforced by `.github/workflows/ci.yml` alone and **must be configured manually** under **GitHub Repository → Settings → Branches → Add branch protection rule (`main`)**:
     - Enable **Require a pull request before merging** (with **Require approvals: 1**).
     - Enable **Require status checks to pass before merging** and select:
       - `TypeScript, Build, Lint & Unit Tests`
       - `Isolated Firebase Emulator Security, Storage & Engine Suite`
     - Enable **Require branches to be up to date before merging**.
     - Disable force-pushes and branch deletion.
- **Future Controls (Not Yet Automated in CI):**
  - **Headless Browser E2E:** Local Chrome `DevToolsActivePort` walkthroughs cannot run in GitHub Actions; add a headless Playwright suite before production launch.
  - **Full Legacy Emulator Matrix:** The remaining 30+ emulator test files in `tests/` can be sharded into CI matrix jobs once runtime budgeting is tuned.
  - **Staging/Production Deployment Checks:** Live Firebase/Vercel smoke tests remain manual/post-deploy until dedicated staging CI credentials are provisioned.

---

## 5. Database Governance

### 5.1 Control Status
- **Existing Controls:**
  - Schema types centralized in `src/types/index.ts`; composite indexes tracked in `firestore.indexes.json` (**44 composite indexes** and **5 field overrides** verified directly).
  - Append-only ledger pattern (`leave_ledger`, `comp_off_ledger`, `audit_logs`) with deterministic document IDs (`CREDIT_{cycleKey}_{empId}_{catCode}`, `COMP_EARN_{empId}_{date}`) and transactional idempotency checks.
  - Immutable policy snapshots (`settings/leave_policy/versions/{versionId}`) preventing historical rule rewrites.
  - Persistent local emulator management (`scripts/emulator-dev.mjs`) preserving `.emulator-data/current` and `firebase-export-*` backups.
  - Isolated DR restore rehearsal (`tests/phase45.drRestoreRehearsal.test.mjs`) verifying selective Firestore + Storage restore, SHA-256 integrity, stale lock clearing, and post-restore `firestore.rules` isolation.
  - Option A cutover dry-run and compensating-transaction rollback design in `src/utils/leaveMigration.ts`.
- **Required Controls:**
  - **Schema Changes:** Identify all readers, writers, `firestore.rules`, `firestore.indexes.json`, reports, and exports before altering any field. Legacy fields (e.g., `casualLeave`, `sickLeave`, `earnedLeave`) must remain backward-compatible until all consumers migrate.
  - **Migrations:** Must be dry-runnable, idempotent, non-destructive, and reversible via compensating transactions (never overwrite historical records or restore stale snapshots blindly).
  - **Backups & Restore Testing:** Never reset or overwrite `.emulator-data/current` or `firebase-export-*` without explicit approval. Production backups and restore drills must follow `docs/PRODUCTION_DEPLOYMENT_AND_DR_RUNBOOK.md`.
- **Future Controls:**
  - Blaze-plan GCP scheduled daily Firestore exports + 7-day PITR + GCS Object Versioning + monthly isolated restore verification.

---

## 6. Deployment & Infrastructure Governance

### 6.1 Control Status
- **Existing Controls:**
  - `vercel.json` enforces the **12/12 Vercel Hobby serverless function limit** (new operations multiplex via `?op=...` onto existing endpoints, with shared `_*.ts` modules) and **2/2 cron schedule limit** (`30 18 * * *` billing, `0 19 * * *` absence + bounded leave-scheduler piggyback).
  - Dedicated staging Firebase project separation documented in `docs/B4_4_STAGING_VALIDATION_REPORT.md` and `docs/PRODUCTION_DEPLOYMENT_AND_DR_RUNBOOK.md`.
  - Bounded batching with `paused_for_continuation`, cursor persistence, and transactional lease locks (`_absenceProcessor.ts`, `_billingAutomation.ts`, `_leaveCreditEngine.ts`).
- **Required Controls:**
  - **Vercel Entrypoint Check:** Verify `find api -maxdepth 3 -name "*.ts" ! -path "*/_*" ! -name "_*" | wc -l` remains `<= 12` before any PR.
  - **Serverless Budget Awareness:** Piggybacked jobs on Vercel Hobby must respect the 10s wall-clock limit (`VERCEL_FUNCTION_MAX_DURATION_MS || 9000`) and defer cleanly when remaining budget is insufficient.
  - **Staging-First Promotion:** Every release must be deployed and smoke-tested in isolated Staging (rules, indexes, APIs, frontend, cron) before Production approval.
  - **Code vs Data Rollback:** Always follow `docs/PRODUCTION_DEPLOYMENT_AND_DR_RUNBOOK.md` — Vercel code rollback does not revert Firestore data.
- **Future Controls:**
  - Vercel Pro upgrade (60s+ function timeout, independent 3rd cron for `leave-scheduler`, log drains, and error-rate alerting).

---

## 7. High-Risk Calculations Governance

### 7.1 Control Status
- **Existing Controls:**
  - **Money:** Integer paise (`grossSalaryPaise`, `amountPaise`, claims/payouts) in backend storage/calculations; rupees formatted only in UI display.
  - **Leave Balances:** Authoritative signed-delta formula `available = sum(tx.daysDelta) - pendingReserved - settlementReserved` in `src/utils/leavePolicyEngine.ts` (`reconcileLeaveCategoryBalance`).
  - **Probation & Proration:** `probationEndDate` / `firstEligibleDate` boundary logic and half-up `0.5`-day rounding (`roundHalfUpToNearestHalf`) centralized in `src/utils/leavePolicyEngine.ts`.
  - **Comp Off:** Separate transactional engine (`api/attendance/comp-off.ts`) enforcing Manager approval, effective-dated v2.1 Attendance Policy `weeklyOffDays` and `holidays` (with legacy `settings/attendance` fallback for unmigrated tenants), same-month future-leave usage, completed-month payout eligibility, and zero double-benefit (`Used` vs `Paid`).
- **Required Controls:**
  - **Single Source of Truth:** Business calculations (leave proration, attendance status, Comp Off, claims, and future payroll/statutory deductions) must live in shared pure TypeScript modules (`src/utils/*` or `api/_lib/*`) reused by both frontend previews and backend transactions — never duplicated in React components.
  - **Independent Validation:** Every high-risk calculation change requires boundary-matrix unit tests + isolated emulator transaction tests + independent read-only audit before sign-off.
  - **No Invented Defaults:** Missing salary, policy, or statutory rates must block the affected calculation with an actionable error rather than guessing values.
- **Future Controls:**
  - Future **Payroll & Statutory Deductions** module (PF, ESI, PT, TDS, LOP deductions, leave encashment payouts) must undergo dual-calculation verification and Finance/HR sign-off before activation.

---

## 8. Module Boundaries & API Contracts

### 8.1 Existing Module & API Map
| Domain | Authoritative Backend Module(s) | Multiplexed Entrypoint (`api/`) | Shared Logic (`src/utils/`) |
|---|---|---|---|
| **Auth & Account / Branding** | `api/auth/login.ts`, `api/auth/account.ts`, `api/auth/_changePassword.ts`, `api/auth/_profileUpdate.ts`, `api/auth/_companyBilling.ts` | `/api/auth/login`, `/api/auth/account` (`?op=change-password`, `?op=profile-update`) | — |
| **Employee Directory & Shifts** | `api/admin/employees.ts`, `api/admin/_shiftAssignments.ts`, `api/admin/_payrollExport.ts` | `/api/admin/employees` | `managerScope.ts` |
| **Admin Settings, Leave & Attendance Policy** | `api/admin/settings.ts`, `api/admin/_leaveFoundation.ts`, `api/admin/_attendanceFoundation.ts`, `api/admin/_leaveAdminOps.ts`, `api/admin/_leaveMigration.ts` | `/api/admin/settings` (`?op=leave-policy`, `?op=attendance-policy`, etc.) | `leavePolicyEngine.ts`, `attendanceStatusEngine.ts` |
| **Leave Credit & Settlement** | `api/admin/_leaveCreditEngine.ts`, `api/admin/_leaveSettlementEngine.ts` | `/api/approvals/action?op=leave-scheduler` | `leavePolicyEngine.ts`, `dateUtils.ts` |
| **Approvals & Requests** | `api/approvals/action.ts`, `api/approvals/_leaveQueues.ts`, `api/approvals/_overtimeWorkflow.ts` | `/api/approvals/action` | `compOffHelpers.ts`, `leavePolicyEngine.ts` |
| **Attendance, Absence & Comp Off** | `api/attendance/punch.ts`, `api/attendance/_absenceProcessor.ts`, `api/attendance/_breakAndShiftEngine.ts`, `api/attendance/comp-off.ts` | `/api/attendance/punch` (`?op=process-absences`), `/api/attendance/comp-off` | `attendanceStatusEngine.ts`, `monthlyAttendanceReport.ts` |
| **Claims & Advances** | `api/claims/submit.ts`, `api/claims/review.ts`, `api/claims/advances.ts`, `api/claims/admin.ts` | `/api/claims/submit`, `/api/claims/review`, `/api/claims/advances`, `/api/claims/admin` | `moneyEngine.ts`, `claimsMoneyHelpers.ts`, `claimsValidation.ts`, `claimsReports.ts` |
| **SaaS & Billing Control Plane** | `api/saas/index.ts`, `api/saas/_billingAutomation.ts`, `api/saas/_tenants.ts`, `api/saas/_plans.ts`, `api/saas/_leaveGovernance.ts`, `api/_lib/billingEngine.ts` | `/api/saas/index` (`?op=process-billing`) | `vercel.json` (2/2 crons, 12/12 API entrypoints) |
| **Notifications & Storage Quota** | `api/_lib/notificationService.ts`, `api/_lib/storageQuota.ts`, `api/_lib/cronAuth.ts`, `api/_lib/firebaseAdmin.ts` | Shared backend services (used by `api/*`) | `notificationNavigation.ts`, `storageFormat.ts` |

### 8.2 Contract Rules
- **Required Controls:**
  - New operations must multiplex onto an existing domain entrypoint (`?op=...` or `action`) rather than adding a 13th file under `api/`.
  - All API handlers must validate method, auth token, role, tenant scope, and payload shape before executing Firestore reads/writes, returning structured JSON `{ error: string }` on `4xx/5xx`.
  - Leave Policy Engine (B5.2) and Comp Off Engine (`comp-off.ts`) must remain decoupled; B5.2 phases must not alter Comp Off schemas or rules.

---

## 9. Mandatory Pre-Release Checklist, Prerequisites & Sign-Off Process

### 9A. Mandatory External Production Prerequisites (Hard Release Blockers)
1. **GCP / Firebase IAM & Backups:** Verify daily Firestore automated backup schedule, Point-in-Time Recovery (PITR), and Cloud Storage Object Versioning in production GCP before cutover; execute and sign off DR restore rehearsal (`phase45.drRestoreRehearsal` verified locally at `1/1` in `698 ms` on `127.0.0.1:38080/39099/39199`).
2. **Firestore Indexes & Rules Deployment Order:** Deploy `44` composite indexes and `5` field overrides (`firestore.indexes.json`) and wait for `READY` state before deploying `firestore.rules`.
3. **PRH-1 Production Backfill:** Complete and verify `effectiveToSortKey` backfill for existing tenants prior to production PRH-1 enforcement (do not deploy rules/indexes or run backfill without explicit approval).
4. **Environment Secrets & Cron Auth:** Verify `CRON_SECRET`, Firebase Admin credentials, and billing webhook secrets in the target Vercel production environment.
5. **Isolated Staging Environment:** Maintain strict separation between staging and production Firebase/Vercel projects (`.firebaserc` boundary).

### 9B. Conditional Infrastructure Recommendations (Non-Blocking)
- **Vercel Pro Upgrade (Conditional):** Recommended if `process-absences` or multi-tenant cron/API execution approaches the Hobby/free-tier `10s` function timeout; currently mitigated via execution-budget checkpointing (`paused_for_continuation`) in `_absenceProcessor.ts`.

### 9C. Pre-Release Checklist
Before any phase sign-off or release promotion:
- [ ] **Scope & Diff:** Only approved-phase files modified; `git diff --check` passes; no unrelated changes or `.emulator-data` / `firebase-export-*` edits.
- [ ] **Entrypoints & Crons:** `api/` non-underscore entrypoints `<= 12`; `vercel.json` crons `<= 2`.
- [ ] **Static & Build Gates:** `npx tsc --noEmit` (frontend + API), scoped `oxlint`, and `npm run build` pass with zero errors.
- [ ] **Test & Emulator Gates:** All `14` pure unit files (`53/53` verified) and all `47` required emulator suites pass; isolated suites (`phaseL5C_stage1`, `phaseS1_leaveGovernance`, `phaseE2_stage1`) run in dedicated emulator instances.
- [ ] **Unresolved Findings Accounted For:** `tests/trackA.regression.test.mjs` (`OPEN`) and the `7` `NOT VERIFIED` Section D retirement candidates tracked explicitly (none silently dropped).
- [ ] **Coordinated Deployment Sequence:** `Verified Backup -> 44 Indexes READY -> Firestore Rules -> Approved Backfills -> Application Build -> Smoke Test`.
- [ ] **Human Sign-Off:** Explicit product/engineering owner approval recorded before Git commit, push, migration, rules/index deployment, or production release.

---

## 10. Phase 4.3 Governance Ownership, API Audit & Stage 2 Requirements (`v1.1`)

### 10.1 Engineering Ownership & Approval Matrix
| Governance Domain | Primary Owner | Independent Reviewer | Approval Authority |
|---|---|---|---|
| **API Auth, RBAC & Tenant Isolation** | Backend Engineer | Security Auditor (`research` / peer) | Tech Lead / User |
| **Firestore Rules & Indexes (`44` indexes)** | Backend / Platform Engineer | Firestore Security Auditor | User Explicit Approval |
| **Payroll, Leave, Comp-Off & Absence Engine** | Domain / Backend Engineer | Payroll Integrity Auditor | User Explicit Approval |
| **Frontend UX, Modals & Self-Approval Parity** | Frontend Engineer | Browser QA (`1280×900` & `390×844`) | User Explicit Approval |
| **CI Matrix, DR & Production Release** | Release / DevOps Owner | Independent Verification Run | User Explicit Approval |

### 10.2 Operation-by-Operation Security Audit (12 Vercel Entrypoints, 2 Crons)
All `12` non-underscore entrypoints under `api/` and `2` scheduled crons in `vercel.json` (`30 18 * * *` `/api/saas/process-billing` and `0 19 * * *` `/api/attendance/process-absences`) are governed as follows:
1. `api/admin/employees.ts` — Authenticated Company Admin (`verifyIdToken` + role/tenant check); manages employee directory, shift assignments (`api/admin/_shiftAssignments.ts`, `shift_assignments_meta` revision), payroll export (`api/admin/_payrollExport.ts`), and neutral geofence defaults.
2. `api/admin/settings.ts` — Authenticated Company Admin (`verifyIdToken`); manages company settings, `_leaveFoundation.ts`, `_leaveAdminOps.ts`, `_leaveMigration.ts`, and `_attendanceFoundation.ts` (PRH-1 publish guard: `409 SHIFT_IN_USE_BY_ACTIVE_ASSIGNMENTS`, `SHIFT_CHANGE_CONFLICT`, `SHIFT_ASSIGNMENT_CONFLICT`, `TOO_MANY_FUTURE_POLICY_VERSIONS`).
3. `api/approvals/action.ts` — Authenticated caller (`verifyIdToken`) or `CRON_SECRET` (`op=leave-scheduler` via `_leaveCreditEngine.ts`); delegates to `_overtimeWorkflow.ts` (normalized `trim().toUpperCase()` self-approval check), `_leaveQueues.ts`, `_leaveSettlementEngine.ts`, cancellation, and regularization with server-side RBAC, manager team scope, and tenant isolation.
4. `api/attendance/comp-off.ts` — Authenticated employee/manager/admin (`verifyIdToken`); enforces manager team scope, self-approval restriction, effective-dated v2.1 policy (`weeklyOffDays`/`holidays`), and anti-double-benefit (`Used` vs `Paid`).
5. `api/attendance/punch.ts` — Authenticated employee/admin (`verifyIdToken`) or `CRON_SECRET` (Vercel cron `0 19 * * *` `/api/attendance/process-absences` -> `op=process-absences` via `_absenceProcessor.ts`); enforces tenant isolation, shift-specific `allowedLocationModes` / `officeGeofenceEnforced`, and transactional check-in/check-out idempotency keys.
6. `api/auth/account.ts` — Authenticated caller (`verifyIdToken`); multiplexes `/api/auth/change-password` (`_changePassword.ts`), `/api/profile/update` (`_profileUpdate.ts`), company billing status (`_companyBilling.ts`), and storage quota (`_storageQuota.ts`) without exposing credentials or secrets.
7. `api/auth/login.ts` — Public credential exchange (`POST`) and `/api/public/branding` (`op=branding`); validates tenant status and issues Firebase custom token/session without leaking secrets.
8. `api/claims/submit.ts` — Authenticated employee/caller (`verifyIdToken`); validates claim inputs, integer-paise amounts, and tenant isolation before creating claim records.
9. `api/claims/review.ts` — Authenticated manager/admin (`verifyIdToken`); enforces manager scope, self-approval restriction, and state transitions on claim reviews.
10. `api/claims/advances.ts` — Authenticated caller/admin (`verifyIdToken`); manages travel/expense advances and prevents double settlement with expenses.
11. `api/claims/admin.ts` — Authenticated Company Admin (`verifyIdToken`); multiplexes `/api/claims/payments` (`_payments.ts`), `/api/claims/site-allowance` (`_siteAllowance.ts`), and `/api/claims/settings` (`_settings.ts`) with integer-paise ledger integrity.
12. `api/saas/index.ts` — Authenticated Super Admin (`verifyIdToken` + Super Admin claim check) or `CRON_SECRET` (Vercel cron `30 18 * * *` `/api/saas/process-billing` -> `op=process-billing`); delegates to `_billing.ts`, `_billingAutomation.ts`, `_tenants.ts`, `_plans.ts`, `_branding.ts`, `_storage.ts`, and `_leaveGovernance.ts`.

### 10.3 Complete 79-File Test Inventory & CI Allocation
Reconciled `tests/` inventory (**79 total files**):
- **14 Pure Unit Files** (`static-and-unit` job — verified `53/53` pass in `4,208 ms`): No emulator required (`phase1d2d` verified emulator-independent).
- **47 Required Emulator Files** (`emulator-suite` + isolated dedicated-emulator jobs): Covers Attendance Policy Engine (A–E2), Leave Policy Engine (B5.2), PRH-1 (`23/23`), PRH-2 Stage 1 (`23/23`) & Stage 2 (`24/24`), L5-D, Claims/Payroll/SaaS/Billing, and DR (`phase45.drRestoreRehearsal` `1/1` in `698 ms`).
  - **Dedicated Emulator Isolation Required (Scope B verified `9/9`):** `phaseL5C_stage1.reliabilityAndGovernance.test.mjs`, `phaseS1_leaveGovernance.test.mjs`, and `phaseE2_stage1.cronAndResumability.test.mjs` must run in dedicated isolated emulator instances.
- **10 Scheduled / Pre-Release Emulator Files:** Retained for scheduled/pre-release execution with explicit owner and frequency where assertion-level PR replacement is not consolidated.
- **8 Excluded-from-PR Candidates (Explicitly Tracked):**
  - **7 Replacement Candidates (`NOT VERIFIED`):** Assertion-level equivalence not yet verified; **must NOT be retired** until verified or retained in scheduled/pre-release runs.
  - **1 Open Known Failure (`OPEN`):** `tests/trackA.regression.test.mjs` — retained open and tracked as release-blocking until triaged and resolved (assertion must not be silently removed/rewritten).

### 10.4 Completed Phase 4.3 Verification Evidence (Scopes A–C & S21 Option 2)
- **Scope A (Date-Dependent Fixtures):** `phaseB412`, `phase1d2b`, `phase1d2c2` — `10/10` pass.
- **Scope B (Dedicated Emulator Isolation):** `phaseL5C_stage1`, `phaseS1_leaveGovernance`, `phaseE2_stage1` — `9/9` pass on isolated emulator ports.
- **Scope C (Corrupted Test Restoration + Company Fixtures):** `phaseS21.policyHydration.test.mjs` restored cleanly against commit `143d74c` with 3 `companies/{companyId}` fixtures.
- **S21 Option 2 Security Regression Fix:** `firestore.rules` (`allow get`/`allow list` separation for `settings/{settingId}` preserving `attendance_migration` Company Admin-only access), `src/services/dbService.ts` (`getArchivedAttendancePolicyVersions()` constrained query), and `tests/prh2.stage2.securityAndCleanup.test.mjs` — `12/12` pass across `phaseS21`, `prh2.stage2`, `prh2.stage1`, `phaseB_attendancePolicy`, and `phaseE16`, plus `tsc`, `oxlint`, `npm run build`, `git diff --check`, and independent security audit PASS.

### 10.5 Phase 4.3 Requirements Register (`P43-REQ-01` .. `P43-REQ-10`)
| Req ID | Requirement | Status | Verification & Remaining Gap |
|---|---|---|---|
| **P43-REQ-01** | Reconcile `ATOMSI-GOV-4.3` baseline (`44` indexes, `5` overrides, `12` entrypoints, `2` crons) | **Documented (v1.1)** | Verified against `firestore.indexes.json`, `api/`, `vercel.json` |
| **P43-REQ-02** | Operation-by-operation auth, RBAC, `CRON_SECRET`, and tenant isolation audit across all `12` entrypoints | **Verified (Read-Only)** | Documented in §10.2; ongoing regression via emulator suites |
| **P43-REQ-03** | Firestore `settings` & `attendance_migration` least-privilege rules + `44` index readiness | **Code Verified / Deploy Pending** | S21 Option 2 `12/12` pass; production deploy awaits approval |
| **P43-REQ-04** | Complete `79`-file test inventory (`14` unit / `47` required / `10` scheduled / `8` excluded) | **Reconciled** | Zero silent omissions; `7` Section D files `NOT VERIFIED` |
| **P43-REQ-05** | Dedicated emulator isolation for `phaseL5C_stage1`, `phaseS1`, `phaseE2_stage1` | **Verified Locally (`9/9`)** | `.github/workflows/ci.yml` expansion **PENDING** |
| **P43-REQ-06** | Track `tests/trackA.regression.test.mjs` failure openly without weakening assertions | **OPEN** | Retained as release-blocking open item |
| **P43-REQ-07** | Static checks (`tsc`, `oxlint`, `git diff --check`, `npm run build`) mandatory per change | **Active** | Verified passing on current working tree |
| **P43-REQ-08** | Backup, PITR, GCS versioning & DR restore rehearsal (`phase45.drRestoreRehearsal`) | **Local DR Verified (`1/1`, `698 ms`)** | Production GCP PITR/backup/staging verification **PENDING** |
| **P43-REQ-09** | Coordinated deployment order (`Backup → Indexes → Rules → Backfill → App → Smoke`) | **Defined (§9A/§9C)** | PRH-1 `effectiveToSortKey` backfill **PENDING** |
| **P43-REQ-10** | Phase 4.3 formal sign-off requires all `P43-REQ-01`..`09` evidence + Stage 2/3 CI & Track A closure | **Pending Sign-Off** | Blocked on `.github/workflows/ci.yml`, `trackA`, and §9A prerequisites |

### 10.6 Legacy Governance & Phase 4.2 Tracking Notes
| Area | Current State | Gap / Risk | Recommended Next Action |
|---|---|---|---|
| **CI/CD Automation** | `.github/workflows/ci.yml` expanded under Stage 3 Scope 2 (`static-and-unit` 14 + 4 isolated emulator jobs covering 48 suites) | First GitHub Actions runner execution pending PR push | Verify live GitHub Actions run durations upon approved PR |
| **Browser E2E in Headless Mode** | Relies on local Chrome `DevToolsActivePort` | Browser walkthroughs block when local Chrome remote debugging is closed | Add headless Playwright test script for critical Admin/Employee flows |
| **Pre-existing Lint Warnings** | `167` warnings, `0` errors in `oxlint` | Pre-existing warnings across older files | Keep new code at 0 warnings; clean legacy warnings in a dedicated pass |
| **Phase 4.2 Minor Notes** | `handleLeaveSchedulerRequest` & `LeaveCreditSchedulerSection` approved | Missing explicit `manager`/`super_admin` `GET` `403` test and stale-UI-cursor preference test | Add those two unit/API assertions in Phase 5+ test expansion |

### 10.7 Controlled Addendum — Stage 3 Scopes 1 & 2 (Approved Revision to Frozen v1.1 Baseline)
Preserving the frozen `v1.1` baseline (`14 + 47 + 10 + 8 = 79`), the following approved Stage 3 updates apply:
1. **Track A Promotion (`tests/trackA.regression.test.mjs`):** Remediated in Stage 3 Scope 1 (emulator project alignment + `TRACKA`-scoped cleanup; `8/8` pass twice consecutively on CI emulator) and promoted from `OPEN` (`P43-REQ-06`) to required PR-gated CI (`ci-security-and-leave`, dedicated `--project demo-aten-test` emulator step).
2. **Updated 79-File Classification (`14 + 48 + 10 + 7 = 79`):**
   - **14 Pure Unit Files (`static-and-unit`, `10 min` timeout):** All 14 pure unit suites enabled in `.github/workflows/ci.yml`.
   - **48 Required Emulator Suites (`47` original + `trackA.regression.test.mjs`, `20 min` timeout per job):**
     - `ci-security-and-leave` (**13**): 11 shared sequential (`auth,firestore,storage`) + dedicated `phaseS1_leaveGovernance` + dedicated `trackA.regression` (`--project demo-aten-test`).
     - `ci-attendance-and-prh` (**13**): 13 shared sequential (`auth,firestore`).
     - `ci-e2-and-l5d` (**9**): 8 shared sequential (`auth,firestore`) + dedicated `phaseE2_stage1`.
     - `ci-leave-claims-saas-dr` (**13**): 12 shared sequential (`auth,firestore,storage`) + dedicated `phaseL5C_stage1`.
   - **10 Scheduled / Pre-Release Suites:** Retained and documented unchanged.
   - **7 Excluded-from-PR Replacement Candidates (`NOT VERIFIED`):** Preserved unchanged and **not retired** (`phaseB45`, `phaseB46`, `phaseB48`, `phaseB49`, `trackB`, `trackC1`, `trackD`).

### 10.8 Controlled Addendum — Stage 3 Scope 3 Closeout (`3A`, `3B-1`, `3B-1A`, `3B-2` & `3C`)
Preserving the frozen `v1.1` baseline and without marking unresolved external/production requirements complete:
1. **Assertion-Level Triage of the 7 `NOT VERIFIED` Candidates (Scope 3A):**
   - Independent assertion-level mapping confirmed that **all 7 suites** (`phaseB45`, `phaseB46`, `phaseB48`, `phaseB49`, `trackB`, `trackC1`, `trackD`) contain unique assertions not duplicated in the 48 PR-gated CI suites; **0 suites were retired**.
2. **Test-Fixture Remediations (Scopes 2A, 3B-1 & 3B-1A):**
   - `tests/phase1b.regression.test.mjs` (`C-03.3` lock serialization & `H-09` Phase E1 `Not Applicable`): **`6/6` PASS** standalone; `ci-security-and-leave` **`68/68` PASS**.
   - `tests/phase1d1.money.test.mjs` (`F1D-02` date-independent month fallback): **`5/5` PASS**.
   - `tests/trackC2.regression.test.mjs` (`rHotel` `stayCheckOutDate` strictly `< stayCheckInDate`): **`8/8` PASS**.
   - `tests/trackB.regression.test.mjs` (explicit `calendarPolicy`, Phase E1/v2.1 `Not Applicable`/`Upcoming`, `AttendancePolicyV2Editor`, `totalPayableDays`): **`9/9` PASS**.
   - `tests/trackD.regression.test.mjs` (`D1` 3-case month-start Sunday matrix, `D4` `Weekly Off – Pending Approval` & `todayIstStr < '${wd.monthKey}-04'`, `SYS-PWD-RESET` dynamic future dates): **`8/8` PASS**.
3. **Scheduled CI Implementation (Scope 3B-2 — `.github/workflows/scheduled-regression.yml`):**
   - Created `.github/workflows/scheduled-regression.yml` (`schedule: '15 21 * * *'` + `workflow_dispatch`, `permissions: contents: read`, `timeout-minutes: 20`, `firebase.ci.json` `38080/39099/39199`, `--only auth,firestore,storage`, `--test-concurrency=1` with `trackC1.regression.test.mjs` first, `actions/upload-artifact@v4` failure logs retained 7 days).
   - **Verified `79/79` CI Coverage:** `.github/workflows/ci.yml` (`14` unit + `48` emulator = `62`) + `.github/workflows/scheduled-regression.yml` (`17` emulator = `10` scheduled + `7` retained unique-coverage suites) = **`79/79`** (`0` duplicates, `0` omissions, `74/74` local assertions PASS in `29.6s`).
4. **Remaining Open / Pending Governance Gaps (Do Not Mark Complete):**
   - **Live GitHub Actions & Branch Protection (§4.1.7, `P43-REQ-05`):** First live GitHub Actions execution of `ci.yml` / `scheduled-regression.yml` and manual `main` branch protection rules remain **PENDING** push/PR approval.
   - **External GCP & Production Prerequisites (§9A, `P43-REQ-03`, `P43-REQ-08`, `P43-REQ-09`):** Production GCP daily backup schedule, PITR, GCS Object Versioning, live GCP restore drill, `44` composite indexes + `firestore.rules` deploy, PRH-1 `effectiveToSortKey` backfill, `CRON_SECRET`/billing secrets, and staging/production Firebase separation (`.firebaserc` absent) remain **PENDING**.
   - **Headless Browser E2E & Legacy Notes (§10.6):** Headless Playwright E2E automation (`Chrome DevTools` fallback), `217` pre-existing `oxlint` warnings, and Phase 4.2 minor `403`/cursor tests remain open for Phase 5+.
   - **Formal Phase 4.3 Release-Gate Sign-Off (`P43-REQ-10`):** Repository/CI scope is verified locally; formal release-gate sign-off remains **PENDING** final user review and §9A external prerequisites.
