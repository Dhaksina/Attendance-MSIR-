# AtomSI HRMS — Firestore Usage & Cost Analysis (Read-Only)

**Repository:** `Attendance-MSIR-` (`feature/phase1-security-auth`)  
**Analysis Type:** Read-only technical and financial modeling (no code, configuration, or billing changes made)  
**Illustrative FX Rate:** `1 USD = ₹85.00 INR` (actual INR invoice totals depend on Google Cloud's monthly billing FX rate)

> [!NOTE]
> **Measured vs. Modeled:** Codebase query shapes, listener counts, page limits, and composite index counts (`34`) below are **directly observed** in the repository. Monthly operation volumes, storage GiB, egress GiB, and dollar/INR totals are **modeled estimates** that must be calibrated against real telemetry once staging is deployed.

---

## 1. Actual Codebase Firestore Findings

### 1.1 Authentication & User Profiles
- `src/context/AuthContext.tsx` (`hydrateFromFirebaseUser`, lines 148 & 212): performs `2` document reads (`companies/{companyId}/employees/{empId}` + `companies/{companyId}`) on initial sign-in and each `onIdTokenChanged` refresh.
- `api/auth/login.ts`: reads `sys_auth_directory/{companyId}__{loginId}`, `companies/{companyId}`, `companies/{companyId}/employees/{empId}`, `sys_rate_limits/{key}`, and writes `sys_rate_limits` / `audit_logs`.

### 1.2 Employee Management & Shift Policies
- `src/services/dbService.ts` (`subscribeToEmployees`, lines 305–361):
  - **Admin:** attaches an **unbounded** `onSnapshot(collection(db, 'companies', companyId, 'employees'))` listener (`N` reads on initial load + delta reads on every punch/status update).
  - **Manager:** attaches `2` listeners (`where('managerEmployeeId', '==', empId)` + `doc(colRef, empId)`).
  - **Employee:** attaches `1` single-document listener.
- `src/services/dbService.ts` (`loadMergedAttendancePolicy`): reads `companies/{companyId}/settings/attendance` (`1` read) + paginated `policy_versions` when `hasArchivedPolicyVersions === true`.

### 1.3 Attendance, Leave, Regularization & Comp Off
- `src/services/dbService.ts`:
  - `subscribeToAttendance` (lines 391–420): bounded by `rollingStartDate` (62 days in `AttendanceContext.tsx`). For **Admin**, initial load reads up to `62 × N_active` documents per session.
  - `subscribeToLeaveRequests` (lines 450–550) & `subscribeToRegularizations` (lines 552+): split into rolling recent window + `where('status', '==', 'Pending')` so pending approvals never age out.
  - `subscribeToCompOffLedger` (lines 961–980) & `subscribeToCompOffPayouts` (lines 982–1001): **unbounded `onSnapshot` listeners** (for `admin`: full collection `onSnapshot(colRef)`; for `manager`: 2 unbounded `onSnapshot` queries; for `employee`: 1 unbounded `onSnapshot` query).
- `api/attendance/punch.ts`: each check-in / check-out executes a transaction reading `attendance/{docId}`, `employees/{empId}`, `settings/attendance` (+ `leave_requests` on check-in), and writes `attendance/{docId}`, `employees/{empId}` (`today*` status fields), and `audit_logs/{logId}`. *(Note: updating `employees/{empId}` on every punch triggers a delta push to any active Admin/Manager `subscribeToEmployees` listener!)*

### 1.4 Claims & Reimbursements (Entitlement-Gated)
- `src/services/claimsDbService.ts`:
  - `subscribeToClaims` (lines 492–512): attaches **5 bucketed queries** (`claims_recent` 3 months, `Pending`, `Manager Approved`, `Approved`, `Returned`). For Managers, `subscribeScopedCollection` splits self + team, resulting in up to **10 concurrent listeners** when Claims are enabled.
  - `subscribeToAdvances`, `subscribeToPayments`, `subscribeToSiteAllowanceRuns`: operational reads bounded by `CLAIMS_OPERATIONAL_PAGE_SIZE` / `getOperationalPayments` / `getOperationalSiteAllowanceRuns`, with cursor pagination for historical views.

### 1.5 Persistent In-App Notifications (B4.1)
- `src/services/notificationClient.ts` & `src/context/NotificationContext.tsx`:
  - `1` bounded `onSnapshot` (`where('recipientUid', '==', uid)`, `orderBy('createdAt', 'desc')`, `limit(50)`).
  - `fetchUnreadNotificationCount` calls `getCountFromServer(...)` on snapshot updates (`1` read unit per `1,000` matched index entries, minimum `1` read per call).
  - `markNotificationsBatchReadInFirestore`: bounded `writeBatch` (chunks of 50, max 100/click).
- `api/_lib/notificationService.ts`: post-commit non-blocking `docRef.create(...)` per recipient (`1` write/recipient; deterministic ID prevents duplicate writes on retry).

### 1.6 Scheduled Jobs (B4.2) & Historical Reports
- **Absence Processor (`api/attendance/_absenceProcessor.ts`, `0 19 * * *`):** paginates companies (`50/page`) and employees (`100/page`), checks attendance/leaves/regularizations/policies, writes `Absent` docs + locks + checkpoints + audit logs.
- **Billing Automation (`api/saas/_billingAutomation.ts`, `30 18 * * *`):** acquires `companies/PLATFORM/locks/billing_automation`, checkpoints `billing_automation_state/daily_run`, paginates companies (`50/page`) and unpaid invoices (`100/page`).
- **Historical Reports (`ReportsPage.tsx`, `MonthlyAttendanceReportPage.tsx`):** on-demand cursor-paginated `getDocs()` when range exceeds 62 days.

### 1.7 Indexes (`firestore.indexes.json`)
- **34** explicit composite indexes (including 2 added in B4.1 for `notifications`), plus Firestore's automatic single-field indexing on all non-excluded fields (including large nested arrays/maps such as `claims.visits[]`, `settings.policyVersions[]`, and `audit_logs.before/after`).

---

## 2. Workload Assumptions

| Parameter | Normal Usage | High Usage |
|---|---|---|
| **Registered vs. Active Employees** | Active = `50 / 100 / 500 / 1,000`; Registered = `+10%` historical | Same |
| **Working Days / Month** | 22 days | 26 days |
| **Daily Active Users (DAU)** | 85% of active employees punch/log in per working day | 95% of active employees + frequent mobile reloads |
| **Managers / Admins** | ~10% Managers; 1–5 Admins (by tier) | ~12% Managers; 2–10 Admins + daily report exports |
| **Claims Enabled** | 50% of active employees submit 1 claim/mo | 80% submit + multiple manager/admin revisions |
| **Data Retention (Storage + Index Overhead)** | ~12 months operational history (`~1.2–1.4 MB / 1,000 emps/mo` incl. indexes) | ~24 months history + heavy claims/audit payloads |

---

## 3. Official Pricing Sources & Calculation Methodology

Official Google Cloud Firestore **Standard Edition** pricing (`cloud.google.com/firestore/pricing`):

| SKU | Daily/Monthly Free Quota (1 DB / project) | `asia-south1` (Mumbai) | `nam5` (US Multi-Region) |
|---|---|---|---|
| **Document Reads** | 50,000 / day (~1,500,000 / mo) | **$0.03** / 100,000 | **$0.06** / 100,000 |
| **Document Writes** | 20,000 / day (~600,000 / mo) | **$0.09** / 100,000 | **$0.18** / 100,000 |
| **Document Deletes** | 20,000 / day (~600,000 / mo) | **$0.01** / 100,000 | **$0.02** / 100,000 |
| **Stored Data (docs + metadata + indexes)** | 1 GiB | **$0.15** / GiB-month | **$0.18** / GiB-month |
| **PITR Storage (7-day window)** | 0 GiB (Blaze required) | **~$0.15** / GiB-month | **~$0.18** / GiB-month |
| **Managed Backup Storage** | 0 GiB (Blaze required) | **$0.03** / GiB-month | **$0.03** / GiB-month |
| **Network Egress** | 10 GiB / month | **~$0.12** / GiB | **~$0.12** / GiB |

*Formula:* `Billable = max(0, Monthly_Usage - Monthly_Free_Quota)`. Total includes primary operations + storage + egress + **PITR** + **30 daily managed backups retained**. (Note: daily free quotas reset daily, so spiky days can incur small overages even if monthly average is below 1.5M; the monthly approximation is shown for capacity planning.)

---

## 4. Monthly Usage & Cost Estimates (4 Deployment Sizes)

### 4.1 Normal Usage Scenario

| Active Emps (Tier) | Reads / mo | Writes / mo | Deletes / mo | DB+Idx Storage | Egress | `asia-south1` Total (USD / INR) | `nam5` Total (USD / INR) |
|---:|---:|---:|---:|---:|---:|---:|---:|
| **50** (Small) | 1,150,000 | 145,000 | 2,000 | 0.06 GiB | 0.5 GiB | **$0.06** (₹5) | **$0.06** (₹6) |
| **100** (Early growth) | 2,750,000 | 290,000 | 4,000 | 0.12 GiB | 1.2 GiB | **$0.50** (₹43) | **$0.88** (₹75) |
| **500** (Medium) | 24,500,000 | 1,450,000 | 15,000 | 0.65 GiB | 6.5 GiB | **$8.35** (₹710) | **$16.03** (₹1,363) |
| **1,000** (Large) | 78,000,000 | 2,950,000 | 30,000 | 1.40 GiB | 14.0 GiB | **$27.07** (₹2,301) | **$52.19** (₹4,436) |

*Breakdown at 1,000 Active Employees (Normal, `asia-south1`):* Base ops + storage + egress = **$25.60** (76.5M billable reads = $22.95, 2.35M billable writes = $2.12, 0.40 GiB billable storage = $0.06, 4.0 GiB billable egress = $0.48) + PITR (`$0.21`) + 30-day Backups (`$1.26`) = **$27.07 / mo (₹2,301)**.

### 4.2 High-Usage Scenario

| Active Emps (Tier) | Reads / mo | Writes / mo | Deletes / mo | DB+Idx Storage | Egress | `asia-south1` Total (USD / INR) | `nam5` Total (USD / INR) |
|---:|---:|---:|---:|---:|---:|---:|---:|
| **50** (Small) | 2,400,000 | 260,000 | 4,000 | 0.10 GiB | 1.2 GiB | **$0.38** (₹32) | **$0.65** (₹55) |
| **100** (Early growth) | 5,800,000 | 520,000 | 8,000 | 0.22 GiB | 2.8 GiB | **$1.52** (₹129) | **$2.82** (₹239) |
| **500** (Medium) | 52,000,000 | 2,700,000 | 30,000 | 1.30 GiB | 15.0 GiB | **$19.05** (₹1,619) | **$36.14** (₹3,072) |
| **1,000** (Large) | 165,000,000 | 5,600,000 | 60,000 | 2.80 GiB | 32.0 GiB | **$59.40** (₹5,049) | **$113.09** (₹9,612) |

*Regional Recommendation:* Deploying in **`asia-south1` (Mumbai)** cuts Firestore read/write unit costs by **50%** vs. `nam5` and reduces latency for Indian workforce tenants.

---

## 5. Optimization Opportunities (Ranked by Impact)

1. **Replace Admin 62-Day `subscribeToAttendance` Live Listener with On-Demand `getDocs` + Today-Only Listener (`AttendanceContext.tsx` / `dbService.ts:391`):**
   - *Current:* At 1,000 employees, each Admin dashboard load reads `62 × 1,000 = 62,000` docs via `onSnapshot`. Across 10 Admin sessions/day × 22 days = **~13.6M reads/mo** (even higher on High Usage: **~35M+ reads/mo**).
   - *Optimized:* Subscribe live only to **today's** attendance (`1,000` docs) + fetch historical 62-day window once on-demand for Reports/Calendar (`~95%` fewer Admin listener reads).
   - *Estimated Savings at 1,000 emp:* **~12M–30M reads/mo** (**$3.60–$9.00/mo** in `asia-south1`; **$7.20–$18.00/mo** in `nam5`).
2. **Bound `subscribeToCompOffLedger` & `subscribeToCompOffPayouts` (`dbService.ts:961–1001`):**
   - *Current:* Unbounded `onSnapshot(colRef)` reads every historical Comp-Off credit and payout ever created on every Admin/Manager/Employee load.
   - *Optimized:* Filter operational listeners to `status == 'Available'` + recent 90 days (matching S2.4 pattern).
   - *Estimated Savings at 1,000 emp (after 12+ months):* **~5M–15M reads/mo** (**$1.50–$4.50/mo** `asia-south1`).
3. **Decouple `employees/{empId}` `today*` Mirror Writes from Every Punch (`api/attendance/punch.ts`):**
   - *Current:* Every check-in and check-out updates `employees/{empId}` (`todayCheckIn`, `todayCheckOut`), which triggers snapshot pushes on every open Admin `subscribeToEmployees` listener (`N` listeners × `2N` updates/day).
   - *Optimized:* Derive today's status from `attendance` (already subscribed!) and stop mirroring `today*` onto `employees/{empId}`—cutting punch writes by ~33% and eliminating Admin employee-directory listener churn.
   - *Estimated Savings at 1,000 emp:* **~88,000–150,000 writes/mo** + **~2M–6M listener reads/mo** (**$0.70–$2.00/mo** `asia-south1`).
4. **Consolidate `subscribeToClaims` 5-Bucket Listener (`claimsDbService.ts:492–512`):**
   - *Current:* Up to 5–10 simultaneous listeners per user when Claims is enabled.
   - *Optimized:* Use `where('claimMonthKey', '>=', recentMonthKey)` + `where('status', 'in', ['Pending', 'Manager Approved', 'Approved', 'Returned'])` (`2` listeners max instead of `5–10`).
   - *Estimated Savings:* **~40–60% fewer Claims listener reads** and lower connection overhead.
5. **Add `fieldOverrides` Index Exemptions (`firestore.indexes.json`):**
   - *Current:* Automatic single-field indexing indexes large nested maps/arrays (`audit_logs.before/after`, `claims.visits`, `settings.policyVersions`).
   - *Optimized:* Exempt non-queried nested blobs to reduce index storage and write amplification by **~20–30%** at scale.

---

## 6. Other Infrastructure Costs (Separated from Firestore)

| Service | Free Tier | Modeled Monthly Cost (50 → 1,000 Active Employees) |
|---|---|---|
| **Firebase Authentication** (Email/Password + Custom Tokens) | 50,000 MAUs free | **$0.00** across all 4 tiers (50–1,000 << 50,000 MAUs) |
| **Cloud Storage for Firebase** (Logos, Avatars, Claim Receipts, Proofs) | 5 GB storage / 1 GB/day egress (Blaze includes free tier; bucket creation requires Blaze) | **$0.00 – $2.50 / mo** (`0.5–50 GB` @ ~$0.02–$0.026/GB + minor egress) |
| **GCS Backup Retention** (Daily Firestore exports) | None | Included in backup column above (**$0.05 – $2.52 / mo** for 30-day retention) |
| **Vercel Hosting & Serverless Functions** | Hobby: **$0/mo** (100 GB bandwidth, 12 functions, daily cron) | **$0/mo** (Hobby) or **$20/mo/seat** (Pro — recommended for production SLA, higher timeouts & frequent cron continuation) |
| **Cloud Scheduler (Optional external cron trigger)** | 3 jobs free / billing account | **$0.00 / mo** (2 cron jobs: billing + absence) |

**Expected Total Monthly Infrastructure Cost (Mumbai `asia-south1`, Normal Usage):**
- **50 employees:** **~$0.06 / mo (₹5)** on Vercel Hobby + Firebase Blaze *(or **$20.06 / mo** with Vercel Pro)*
- **100 employees:** **~$0.50 / mo (₹43)** on Vercel Hobby + Firebase Blaze *(or **$20.50 / mo** with Vercel Pro)*
- **500 employees:** **~$8.35 / mo (₹710)** Firestore + **~$0.50** Storage *(plus **$20/mo** if Vercel Pro)*
- **1,000 employees:** **~$27.07 / mo (₹2,301)** Firestore + **~$1–$2.50** Storage *(plus **$20/mo** if Vercel Pro)*

---

## 7. Limitations & Items Requiring Staging Measurement

1. **Daily vs. Monthly Free Quota Granularity:** Firestore enforces free quotas **daily** (50K reads / 20K writes), not monthly. Heavy month-end report/export days can incur small daily overages even in the 50–100 employee tiers.
2. **Real Document Size & Index Overhead:** Exact GiB/employee depends on real claim attachment metadata, `visits[]` array length, and `audit_logs` volume—measure in staging after 30 days of synthetic load.
3. **Browser Tab Behavior:** Persistent background tabs keep `onSnapshot` listeners open; actual reconnect/resume read counts depend on user tab habits and offline persistence.
