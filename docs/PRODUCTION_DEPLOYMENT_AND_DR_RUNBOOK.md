# AtomSI HRMS — Production Deployment, Backup, Disaster Recovery & Staging Readiness Runbook

**Repository:** `Attendance-MSIR-`  
**Branch baseline:** `feature/phase1-security-auth`  
**Scope:** Firestore & Firebase Storage backup/recovery, proposed RTO/RPO targets, isolated DR & rollback procedures, staging readiness assessment, ordered staging deployment checklist, functional validation plan, and operational monitoring.

> [!CAUTION]
> **Critical Architectural Separation:** **Firestore data restoration and application code rollback are completely separate operations.** Rolling back a Vercel deployment reverts frontend/serverless code only—it does **not** revert Firestore documents, Firebase Storage objects, or Firebase Auth custom claims. Conversely, restoring Firestore/Storage data does **not** revert Vercel code, `firestore.rules`, or `firestore.indexes.json`. Always verify schema, index, and rule compatibility before pairing an application version with a restored dataset.

---

## 1. Repository vs. External Infrastructure Boundary

| Capability | Configured in Repository | Requires External GCP / Firebase / Vercel Setup |
|---|---|---|
| **Firestore Rules & Indexes** | Yes (`firestore.rules`, `firestore.indexes.json` — 44 composite indexes) | Yes — deploy to target project (`firebase deploy --only firestore:rules,firestore:indexes`) |
| **Storage Rules** | Yes (`storage.rules`) | Yes — deploy to target project (`firebase deploy --only storage`) |
| **Cron Schedules & Security Headers** | Yes (`vercel.json` — `30 18 * * *` billing, `0 19 * * *` absence, HSTS/CSP/XFO) | Yes — `CRON_SECRET` env var in Vercel; Vercel Pro/external scheduler if intra-day continuation is required |
| **Super Admin Provisioning** | Yes (`scripts/provision-super-admin.mjs`) | Yes — run locally/CI against target project with Admin SDK credentials |
| **Firestore Scheduled Exports & PITR** | No (GCP/Firebase console or Terraform/gcloud) | **Yes** — Blaze plan + Google Cloud Firestore Backups/PITR + GCS bucket + IAM |
| **Cloud Storage Object Versioning** | No (GCS bucket setting) | **Yes** — Blaze plan + `gsutil versioning set on` + lifecycle policy |
| **Dedicated Staging Project & `.firebaserc`** | **No** (no `.firebaserc` exists in repo) | **Yes** — create separate staging Firebase project + bind Vercel Preview env vars |
| **Alerting & Log Sinks** | No | **Yes** — GCP Cloud Monitoring + Vercel Log Drains / Alerts |

---

## 2. Firestore Backup Strategy

### 2.1 Supported Google Cloud / Firebase Capabilities (External Setup Required)
1. **Managed Daily Firestore Backups / Scheduled Exports:**
   - **Recommended schedule:** Daily at **20:30 UTC (02:00 IST)** — after both daily cron windows (`18:30 UTC / 00:00 IST` billing and `19:00 UTC / 00:30 IST` absence processing) complete.
   - **Target:** Dedicated GCS backup bucket (e.g., `gs://<project>-firestore-backups/`) in the **same region/multi-region** as the Firestore database (`nam5` / `asia-south1`, matching production).
   - **Retention:** Keep **30 daily backups** + **12 monthly snapshots** (via GCS Object Lifecycle Management) for financial/audit compliance.
2. **Point-in-Time Recovery (PITR):**
   - Enable Firestore **PITR** (Blaze plan) for a **7-day recovery window** (1-minute granularity).
   - Allows restoring to any minute within the last 7 days into a new/isolated database or recovery project without waiting for a scheduled export.
3. **Encryption & Access Control:**
   - Google-managed encryption at rest (AES-256) by default (CMEK optional via Cloud KMS).
   - **Strict IAM isolation:** Only a dedicated backup service account (`roles/datastore.importExportAdmin` + `roles/storage.objectCreator` on the backup bucket) may write exports. No application runtime service account or company/tenant user may read, list, or delete backup buckets.
   - Enable **Uniform Bucket-Level Access** and **Public Access Prevention (`enforced`)** on the backup bucket.
4. **Backup Monitoring & Verification:**
   - Configure Cloud Monitoring alert on Firestore export job failure (`datastore.googleapis.com` / Cloud Scheduler job status != `OK`) and GCS object creation absence (>26h since last export).
   - Monthly automated/manual verification: restore latest export into an isolated recovery Firebase project and verify collection counts.

---

## 3. Firebase Storage Backup Strategy

AtomSI stores tenant-scoped files in Firebase Storage under company/employee prefixes (`companies/{companyId}/...`, `branding/{companyId}/...`, `claims/...`, `employees/...`, `leaves/...`, `billing/...`) with quota tracking in Firestore (`companies/{companyId}.storageUsedBytes` and `storage_objects`).

### 3.1 Recovery Controls (External GCS Bucket Configuration Required)
1. **Object Versioning:** Enable **Cloud Storage Object Versioning** on the Firebase Storage bucket so deleted or overwritten files (avatars, claim receipts, leave attachments, company logos, payment proofs) are retained as **noncurrent versions**.
2. **Lifecycle & Retention Policy:** Retain noncurrent object versions for **30 days** (or 90 days for `billing/` payment proofs) before permanent deletion, balancing recovery safety against storage cost.
3. **Soft Delete / Bucket Access Restrictions:** Enable GCS Soft Delete (default 7 days) + Uniform Bucket-Level Access + Public Access Prevention. Never grant cross-tenant or public listing on the Storage bucket.
4. **Firestore ↔ Storage Consistency:**
   - Never restore a Storage object into a different `companyId` prefix.
   - After recovering deleted/overwritten tenant files, run the existing **Storage Reconciliation** (`reconcileCompanyStorage` via Super Admin → Storage Management) so `storageUsedBytes`, `storageFileCount`, and `storage_objects` metadata match actual Storage objects without double counting.
   - Verify recovered `downloadToken` / signed URLs or regenerate metadata references so existing Firestore claim/employee/branding links resolve cleanly.

---

## 4. Proposed RTO & RPO Targets

> [!IMPORTANT]
> **Proposal Only:** The targets below are **proposed starting targets**, not currently achieved or contractually committed SLAs. Achieving them requires enabling paid Firebase Blaze / GCP backup features and Vercel Pro (for higher serverless limits and alerting).

| Metric | Proposed Starting Target | Required Configuration / Plan | If Missed / Failed |
|---|---|---|---|
| **Firestore RPO** | **≤ 24 hours** (with daily scheduled exports) | Firebase Blaze + Cloud Scheduler daily `gcloud firestore export` to GCS | Trigger immediate manual export; escalate if 2 consecutive exports fail |
| **Firestore PITR** | **7-day window** (1-min granularity) | Firebase Blaze + Firestore PITR enabled in GCP Console | Fall back to latest daily GCS export |
| **Storage RPO** | **Near-zero for overwrites/deletes** (via Object Versioning) | GCS Object Versioning enabled + 30-day noncurrent lifecycle | Only unversioned objects deleted before versioning was enabled are unrecoverable |
| **Application RTO** | **4–8 hours** initial target | Documented DR runbook + pre-created recovery project + Vercel CLI/dashboard access | Communicate maintenance window to tenants; keep app in maintenance/read-only state |

**Operating Mode During Recovery:**
- During Firestore/Storage restoration, **do not allow mutating writes** against the recovering database (either pause Vercel traffic / show a maintenance page or temporarily suspend mutating APIs) so partial writes do not corrupt financial/attendance reconciliation. Read-only inspection may be performed by operators against the isolated recovery project before traffic cutover.

---

## 5. Disaster Recovery & Rollback Runbook

### A. Daily Backup Operations
1. Verify Cloud Scheduler daily export (`20:30 UTC / 02:00 IST`) completed with `SUCCESS` and created `_OVERALL_EXPORT_METADATA` in `gs://<backup-bucket>/<YYYY-MM-DD>/`.
2. Enforce 30-day daily / 12-month monthly retention via GCS lifecycle rules; grant backup bucket `roles/storage.objectAdmin` only to break-glass Platform Owners.
3. **Failed-backup response:** Investigate IAM/quota error → run manual `gcloud firestore export` immediately → confirm completion before next billing/absence cron window.

### B. Firestore Recovery Procedure
1. **Identify recovery point:** Choose exact PITR timestamp (within 7 days) or latest verified daily GCS export prefix.
2. **Restore to isolated recovery project FIRST:**
   ```bash
   gcloud firestore import gs://<backup-bucket>/<YYYY-MM-DD>/ --project=<recovery-project-id>
   ```
   *(Or for PITR, restore into a separate Firestore database in the recovery project.)*
3. **Verify integrity before cutover:**
   - Check collection counts: `companies`, `sys_super_admins`, `sys_auth_directory`, `companies/PLATFORM/invoices`, `companies/PLATFORM/subscription_plans`, `companies/PLATFORM/notifications`.
   - Verify tenant isolation: spot-check `MSIR` and any additional tenants (`employees`, `attendance`, `leave_requests`, `leave_policy`, `leave_balances`, `leave_ledger`, `leave_credit_runs`, `comp_off_ledger`, `claims`, `notifications`) to confirm no cross-company mixing.
   - Verify financial & leave precision: confirm integer `paise` fields (`totalClaimedPaise`, `totalApprovedPaise`, `totalPayablePaise`, `contractedMonthlyPricePaise`), invoice immutability, and `reconcileLeaveCategoryBalance` parity against `leave_ledger`.
   - Verify attendance history & `companies/{id}/settings/attendance` + `policy_versions` + `settings/leave_policy/versions` archives.
   - Verify `companies/PLATFORM/locks/*`, `billing_automation_state/daily_run`, and `companies/{id}/leave_credit_runs/_lock_company` are not stuck in `running` from a pre-crash snapshot.
4. **Obtain explicit Product Owner approval** before switching DNS/Vercel env vars or importing into the target project.

### C. Storage Recovery Procedure
1. Identify missing or corrupted object paths from Firestore references (`receiptUrl`, `avatarUrl`, `branding.logoUrl`, `proofStoragePath`).
2. List noncurrent versions in GCS:
   ```bash
   gcloud storage ls -a gs://<storage-bucket>/<exact-object-path>
   ```
3. Restore the exact pre-incident generation to the **exact same tenant path** (`gs://<storage-bucket>/companies/<companyId>/...`), never across tenants.
4. Verify object metadata, MIME type, size, and `storage.rules` tenant isolation.
5. Trigger `reconcileCompanyStorage` from Super Admin → Storage Management to re-sync `storageUsedBytes` and `storage_objects`.

### D. Full Application Recovery (Catastrophic Project Loss)
1. Provision fresh Firebase project (Blaze), enable Email/Password Auth, Firestore, and Storage.
2. Restore Firestore export and Storage objects from GCS backup bucket.
3. Deploy `firestore.rules`, `firestore.indexes.json` (all 44 indexes), and `storage.rules`.
4. Recreate/verify Firebase Auth users & custom claims (`sys_super_admins` and `sys_auth_directory` `authUid` alignment; run `scripts/provision-super-admin.mjs` if bootstrapping emergency access).
5. Configure Vercel Environment Variables (`VITE_FIREBASE_*`, `FIREBASE_SERVICE_ACCOUNT_JSON`, `CRON_SECRET`, `TRUSTED_PROXY_IPS`) and redeploy verified Git commit.
6. Validate custom domain, TLS, security headers, `/api/saas/process-billing`, `/api/attendance/process-absences`, and run full 4-role smoke tests.

### E. Application Rollback Procedure
1. **Vercel Rollback:** Promote the previous known-good Vercel deployment in Vercel Dashboard → Deployments → *Promote to Production* (instant code rollback).
2. **Rules & Indexes Rollback:** If the failed release modified `firestore.rules` or `storage.rules`, check out the previous Git tag/commit and run `firebase deploy --only firestore:rules,storage`. Do **not** blindly delete Firestore indexes during an active rollback.
3. **Database Migration Limitations:** Schema/data migrations (e.g., `scripts/migrateMoneyPrecision.ts` or new `paise` / `notifications` fields) are forward-only; if a release introduced incompatible writes, restore Firestore from PITR/backup separately after rolling back code.
4. **Communication & Approval:** Obtain Product Owner sign-off before production rollback or data restore; notify affected Company Admins if a maintenance window is required.

---

## 6. Staging Environment Assessment

### Current Repository Inspection Findings
- `.firebaserc`: **Not present** in repository.
- `firebase.json`: Configures rules/indexes and local emulators only (`9099`, `8080`, `9199`).
- `vercel.json`: Configures rewrites, `30 18 * * *` billing cron, `0 19 * * *` absence cron, and security headers/CSP. No staging-specific project ID is hardcoded.
- `.env.example`: Updated with Firebase client, Admin SDK, `CRON_SECRET`, `TRUSTED_PROXY_IPS`, and emulator-only flags.
- **Conclusion:** **No dedicated staging Firebase project or Vercel Preview binding is currently configured in the repository.** External setup is required (see Section 7).

---

## 7. Ordered Staging Deployment Checklist

Execute in strict order when provisioning staging (never using production credentials or data):

1. **Create Dedicated Staging Firebase Project** (distinct from production, e.g., `atomsi-hrms-staging`; record in local `.firebaserc` alias `staging` when approved).
2. **Enable Firebase Services:** Authentication (Email/Password provider; configure authorized domains for `*.vercel.app` preview URL), Cloud Firestore (production mode, target region), Cloud Storage.
3. **Deploy Firestore Rules:** `firebase deploy --only firestore:rules --project <staging-id>` (includes B4.1 notifications & B4.2 catch-all deny).
4. **Deploy Storage Rules:** `firebase deploy --only storage --project <staging-id>`.
5. **Deploy All 44 Firestore Composite Indexes:** `firebase deploy --only firestore:indexes --project <staging-id>` (includes B4.1 `notifications` and B5.2 `leave_ledger`/`leave_settlement_proposals` indexes) and wait for all indexes to reach `Enabled`.
6. **Generate Staging Firebase Admin SDK Credentials:** Create service account key JSON (for `FIREBASE_SERVICE_ACCOUNT_JSON`).
7. **Configure Vercel Preview Environment Variables:** Set `VITE_FIREBASE_*` (staging web app), `FIREBASE_SERVICE_ACCOUNT_JSON` (staging), `TRUSTED_PROXY_IPS`, and ensure `VITE_USE_FIREBASE_EMULATORS` and `*_EMULATOR_HOST` are **absent**.
8. **Configure `CRON_SECRET`:** Generate a high-entropy random secret (`openssl rand -hex 32`) in Vercel Preview env vars.
9. **Verify Security Headers & CSP:** Confirm `vercel.json` headers are active on the Vercel Preview domain and verify zero CSP console errors.
10. **Deploy Staging Preview:** Deploy `feature/phase1-security-auth` to Vercel Preview.
11. **Provision Staging Super Admin:** Run `node scripts/provision-super-admin.mjs --id SA_STAGING --name "Staging Super Admin"` against staging Admin SDK credentials; log in at `/superadmin/login` and complete forced first-login password change.
12. **Create Staging Tenants & Test Commercial Flows:** Create synthetic staging company (e.g., `STG_ALPHA`) via Super Admin Console, upload branding logo, set storage quota, configure Billing Supplier Details, assign a test subscription plan, and run Section 8 validation.

---

## 8. Staging Functional Validation Plan

Use **synthetic staging accounts only** (never production data, never real payments, never external email/SMS/push):

1. **Authentication & Tenancy:** Super Admin login (`/superadmin/login`), Company Admin / Manager / Employee login (`/?c=<STG_CODE>`), forced password change, company branding logo display, cross-tenant isolation check between 2 staging companies.
2. **Attendance:** GPS check-in/check-out, `Permissions-Policy` geolocation prompt, attendance history, company timezone & effective-dated shift rules, absence processing (`/api/attendance/process-absences` with `CRON_SECRET` and manual Admin trigger).
3. **HRMS Workflows:** Leave application & Manager/Admin approval/rejection, Permission request & approval/rejection, Attendance Regularization, Weekly-off Comp-Off checkout & approval/payout, Claims submission/review/payment (when `claimsEnabled`), Employee create/deactivate/reactivate.
4. **Notifications (B4.1):** Real-time bell badge update, popover & `/notifications` page, unread/category filters, `Mark as read` & `Mark All as Read`, persistence across full page refresh, Super Admin `PLATFORM` scope isolation, zero cross-tenant leakage.
5. **SaaS Billing (B4.2):** Company onboarding, plan assignment, invoice PDF/preview, synthetic payment proof upload & Super Admin verification/rejection, suspension & reactivation, `/api/saas/process-billing` with `CRON_SECRET` (verify 200 OK, wrong secret 401, concurrent 409).
6. **Security:** Direct client Firestore/Storage tamper attempts denied, CSP/HSTS/XFO headers present on responses, zero console errors across `1440px`, `768px`, and `390px`.

---

## 9. Monitoring & Alerting Recommendations

| Signal | Native Availability | External Setup Required |
|---|---|---|
| **API 5xx Errors & Latency** | Vercel Function Logs (24h Hobby / longer Pro) | Vercel Log Drain → Datadog / Better Stack / Axiom + 5xx spike alert |
| **Firebase Auth Failures / Brute Force** | Rate-limit records in `sys_rate_limits` & `audit_logs` | Alert on spike in `401` / `429` on `/api/auth/login` |
| **Firestore Availability, Reads & Quota** | Firebase / GCP Console Firestore Usage tab | GCP Cloud Monitoring quota & latency alerts |
| **Storage Failures & Quota Thresholds** | In-app 80%/90%/100% notifications + `storage_objects` | GCP Cloud Monitoring Storage error-rate alert |
| **Billing & Absence Cron Failures / Paused Runs** | `BILLING_AUTOMATION_ERRORS` Super Admin notification + `absence_cron_state` / `billing_automation_state` | External heartbeat / cron monitor + alert on `status: 'partial_failure'` or `'paused_for_continuation'` |
| **Failed Backups** | GCP Firestore Export / Scheduler status | Cloud Monitoring alert on export job failure or missing daily export |
| **Notification Persistence Failures** | Structured `[notification]` redacted `console.warn` logs | Log drain alert matching `[notification] partial delivery failure` |

---

## 10. Incident Response, Environment Separation & Control Maturity (Phase 4.5)

### 10.1 Environment & Backup Separation
| Environment | Firebase / Emulator Target | Backup Mechanism | Isolation Rule |
|---|---|---|---|
| **Production** | Production Firebase project (Blaze) | Managed daily GCS exports (`20:30 UTC`) + 7-day PITR + GCS Object Versioning | Dedicated prod backup bucket (`gs://<prod>-firestore-backups`); never imported to staging/dev with real PII |
| **Staging** | Dedicated staging Firebase project | Separate staging GCS bucket / synthetic snapshots | Synthetic data only; never shares buckets, secrets, or `CRON_SECRET` with production |
| **Local Persistent Dev** | Local emulator (`28080/29099/29199`) | `.emulator-data/current` + preserved `firebase-export-*` snapshots | Managed via `scripts/emulator-dev.mjs`; never overwritten without approval |
| **CI Isolated Tests** | Ephemeral emulator (`38080/39099/39199`, `firebase.ci.json`) | In-test synthetic seeding (`tests/phase45.drRestoreRehearsal.test.mjs`) | Destroyed cleanly on `firebase emulators:exec` exit |

### 10.2 Incident Response & Escalation Matrix
| Scenario | Immediate Containment | Responsible Roles & Escalation | Recovery & Approval Gate |
|---|---|---|---|
| **Accidental Deletion** | Freeze mutating admin/batch actions; identify exact deletion timestamp | Engineering Lead → Product Owner | Selective PITR / GCS restore into isolated recovery project → verify counts & checksums → Product Owner approval before prod import |
| **Data Corruption / Bad Release** | Roll back Vercel deployment to previous known-good build immediately | Engineering Lead → Product Owner | Assess forward-only writes; restore Firestore to pre-incident PITR timestamp or post compensating ledger entries (`ROLLBACK_*`) |
| **Credential Compromise** | Rotate `CRON_SECRET` / Firebase Service Account JSON; bump `authVersion` on affected users to revoke tokens immediately | Security/Engineering Lead → Platform Owner | Audit `audit_logs` & `sys_rate_limits` for unauthorized access; re-verify `firestore.rules` & `storage.rules` |
| **Firebase / Vercel Service Outage** | Enable read-only/maintenance notice; monitor GCP/Vercel status dashboards | On-Call Engineer → Product Owner | No blind retries on locked runs; verify idempotent cron resumption (`billing`, `absence`, `leave-scheduler`) post-recovery |

### 10.3 Backup & Recovery Control Classification
- **Implemented & Verified Locally:**
  - `tests/phase45.drRestoreRehearsal.test.mjs`: Automated isolated emulator rehearsal verifying Firestore + Storage backup/restore, SHA-256 object integrity, selective tenant restore without overwriting newer cross-tenant records, stale lock cleanup, `reconcileLeaveCategoryBalance` parity, and post-restore `firestore.rules` enforcement.
  - Persistent local emulator snapshots (`scripts/emulator-dev.mjs`, `firebase-export-*`).
- **Configured in Repo (Untested Against Live Cloud Until Staging Provisioned):**
  - `firestore.rules`, `storage.rules`, `firestore.indexes.json` (44 indexes), `vercel.json` security headers/crons, `tests/phaseB1.storageManagement.test.mjs`.
- **Future / External Setup Required (Blaze / Paid Cloud Services):**
  - GCP Cloud Scheduler daily Firestore exports, 7-day PITR, GCS Object Versioning & lifecycle retention rules, Cloud Monitoring backup-failure alerts, and Vercel Pro log drains.
