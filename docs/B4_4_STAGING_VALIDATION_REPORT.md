# AtomSI — Phase B4.4: Staging Environment Readiness & Validation Report

**Status:** **PENDING USER APPROVAL & EXTERNAL STAGING PROVISIONING**  
**Repository:** `Attendance-MSIR-`  
**Branch:** `feature/phase1-security-auth`  
**HEAD:** `b2175f2` (with B4.1, B4.2, and B4.3 local changes preserved uncommitted)  
**Assessment Date:** 2026-12-18  

> [!IMPORTANT]
> Per Phase B4.4 completion rules, **B4.4 cannot be marked complete until a dedicated staging Firebase project and Vercel Preview environment are provisioned, deployed, and validated end-to-end.** No external cloud resources were created or modified during this assessment.

---

## 1. Infrastructure Readiness Assessment

### 1.1 Firebase Account & Project Inspection
- `npx firebase projects:list` returned **1 project total**:
  - `attendancemsir` (`AttendanceMSIR`, Project Number `491558078957`)
- **No dedicated staging Firebase project exists.** Deploying staging rules, indexes, or synthetic test data to `attendancemsir` would violate strict staging/production isolation.
- `.firebaserc` is **not present** in the repository.

### 1.2 Vercel Account & Project Inspection
- `npx vercel whoami`: logged in as `dhaksina`, active team `dm-f170 (DM)`, plan: **Hobby**.
- `.vercel/` link metadata exists locally.
- `vercel.json` is configured with:
  - 11 rewrites (including `/api/saas/process-billing` and `/api/attendance/process-absences`).
  - 2 daily crons (`30 18 * * *` billing at 00:00 IST; `0 19 * * *` absence at 00:30 IST).
  - Global HTTP security headers (`Strict-Transport-Security`, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, `Content-Security-Policy`).
- **API Function Limit:** **12 / 12** non-underscore serverless entrypoints under `api/` (at the Vercel Hobby limit; zero room for extra standalone functions).

### 1.3 Repository Configuration Readiness
| Artifact | Status | Notes |
|---|---|---|
| `firestore.rules` | Ready locally (not deployed) | Includes B4.1 per-recipient notifications & B4.2 catch-all deny |
| `firestore.indexes.json` | Ready locally (not deployed) | **34** composite indexes (includes 2 B4.1 `notifications` indexes) |
| `storage.rules` | Ready locally (not deployed) | Tenant-isolated + suspension/quota enforced |
| `api/_lib/cronAuth.ts` | Ready locally | Constant-time SHA-256 + `timingSafeEqual` `CRON_SECRET` check |
| `api/saas/_billingAutomation.ts` | Ready locally | Distributed lock + durable continuation checkpoint + time guard |
| `.env.example` | Ready locally | Updated with Firebase client/Admin, `CRON_SECRET`, `TRUSTED_PROXY_IPS`, emulator warnings |
| `docs/PRODUCTION_DEPLOYMENT_AND_DR_RUNBOOK.md` | Ready locally | B4.3 backup, DR, rollback & 12-step staging checklist |

---

## 2. Configuration Completed vs. Pending

- **Completed (Local Repository Only):**
  - B4.1 Persistent In-App Notifications (`api/_lib/notificationService.ts`, `NotificationContext`, `NotificationBell`, `NotificationsPage`, `firestore.rules`, `firestore.indexes.json`).
  - B4.2 Billing Cron Routing, Constant-Time Auth, Distributed Lock & Continuation, Security Headers/CSP, Catch-All Deny Rule, `.env.example`.
  - B4.3 Backup/DR Runbook (`docs/PRODUCTION_DEPLOYMENT_AND_DR_RUNBOOK.md`) and isolated emulator DR restore drill.
  - B4.4 Pre-flight Staging Infrastructure Assessment & this report.

- **Pending (Requires External Cloud Provisioning & User Approval):**
  1. Dedicated staging Firebase project creation (distinct from `attendancemsir`).
  2. Enabling Firebase Authentication (Email/Password + authorized `*.vercel.app` domain), Cloud Firestore, and Cloud Storage on staging.
  3. Enabling Blaze / GCS Object Versioning / scheduled Firestore exports / PITR on staging if real backup validation is to be exercised on staging.
  4. Generating staging Firebase Admin SDK service account JSON (`FIREBASE_SERVICE_ACCOUNT_JSON`).
  5. Deploying `firestore.rules`, `storage.rules`, and all 34 `firestore.indexes.json` indexes to staging.
  6. Configuring Vercel Preview environment variables (`VITE_FIREBASE_*`, `FIREBASE_SERVICE_ACCOUNT_JSON`, `CRON_SECRET`, `TRUSTED_PROXY_IPS`).
  7. Deploying Vercel Preview and provisioning staging Super Admin (`scripts/provision-super-admin.mjs`) + synthetic staging tenants.
  8. Executing live 4-role staging functional, security, and backup/recovery validation.

---

## 3. Manual Actions / Approvals Required From Product Owner

Before proceeding with staging provisioning and deployment, please confirm/approve:
1. **Create a new dedicated staging Firebase project** (e.g., `atomsi-hrms-staging`) separate from `attendancemsir`, and confirm whether it can be placed on the **Blaze** plan (required for Cloud Storage, scheduled Firestore exports, PITR, and Cloud Functions/external calls if any).
2. **Approve configuring `.firebaserc`** with a `staging` alias pointing to the new staging project ID.
3. **Approve adding Vercel Preview Environment Variables** (`VITE_FIREBASE_*` for staging, `FIREBASE_SERVICE_ACCOUNT_JSON`, `CRON_SECRET`, `TRUSTED_PROXY_IPS`) on team `dm-f170`.
4. **Approve deploying a Vercel Preview build** from `feature/phase1-security-auth` (or specify how uncommitted B4.1–B4.4 local changes should be committed/pushed first so Vercel Preview builds them).
5. **Confirm whether Vercel Hobby is acceptable for initial staging** (12-function limit respected, daily crons only, no automatic intra-day continuation polling without an external trigger).

---

## 4. Environment Separation Verification

- **Verified:** `attendancemsir` was **not** accessed, modified, or deployed to.
- **Verified:** Local `.env` was **not** modified.
- **Verified:** All 3 preserved emulator backup folders (`firebase-export-1797247756370kJ0WNo/`, `firebase-export-1797247765740vg9Nu0/`, `firebase-export-1797251257157OVqJxQ/`) remain untouched.

---

## 5. Latest Verified Local Test Results (Emulator & Build Baseline)

| Check | Result | Notes |
|---|---|---|
| `npm run build` (`tsc -b && vite build`) | **PASS** (0 errors) | Production bundle built cleanly |
| `npx oxlint --quiet` | **PASS** (0 errors, 162 warnings) | Pre-existing warnings only |
| `git diff --check` | **PASS** (0 issues) | Clean whitespace/EOF |
| All 33 Node Regression Suites (`tests/*.test.mjs`) | **33/33 PASS (163/163 tests)** | Includes `phaseB41.notifications.test.mjs` (5/5) & `phaseB42.billingCron.test.mjs` (3/3) |
| Storage Security Rules (`scratch/test_storage_rules.mjs`) | **5/5 PASS** | Isolated emulator |
| B4.3 Isolated Emulator DR Restore Drill | **PASS** | Synthetic Firestore + Storage SHA-256 + rules isolation |
| **Live Staging Deployment & Validation** | **PENDING** | Blocked awaiting staging Firebase project & Vercel Preview approval |

---

## 6. Security Findings, Known Limitations & Remaining Blockers

- **BLOCKER (Staging Completion):** No staging Firebase project exists yet (`attendancemsir` is the only project in the Firebase account).
- **HIGH (External Configuration):** Vercel team `dm-f170` is on **Hobby** (`12/12` serverless entrypoints used; daily cron limit means >50-company continuation requires Pro or an external scheduler).
- **MEDIUM (External Configuration):** Real GCP Firestore scheduled exports, PITR, and GCS Object Versioning cannot be validated on emulators and require a Blaze-enabled staging/production project.
- **LOW:** Uncommitted B4.1–B4.4 local changes must be committed/pushed (with user approval) before a Git-triggered Vercel Preview deployment will include them.

---

## 7. Production Readiness Assessment

- **Codebase & Local Security/Regression Gates:** **READY** (168/168 automated tests pass, 0 build/lint errors, B4.1–B4.3 complete locally).
- **Staging & Production Infrastructure:** **NOT YET READY** until a dedicated staging Firebase project is provisioned, `firestore.rules`/`storage.rules`/34 indexes are deployed to staging, Vercel Preview env vars are configured, and live staging validation passes.
