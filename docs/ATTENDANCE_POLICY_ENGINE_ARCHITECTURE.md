# AtomSI HRMS — Attendance Policy Engine Architecture v2.1

**Document ID:** `ATOMSI-ATT-ARCH-v2.1`
**Status:** Revised Architecture v2.1 (Strictly Documentation Only — zero application code, rules, indexes, tests, configuration, or data modified)
**Version History:**
- `v1.0` — Initial multi-tenant Attendance Policy Engine architecture from Phase A audit.
- `v1.1` — Incorporated 4 confirmed business decisions (late reporting flag, early departure `flag_only` default, no double benefit on Comp Off vs OT, empty `holidays: []` default) and 10 core corrections.
- `v1.2` — Added Comp Off compatibility layer, removed `fallbackHalfDayWhenThresholdsDisabled`, added multi-shift assignments, numeric `payableDays`/`lossOfPayDays` contract, atomic version counter, and `punch_tracked` break schema.
- `v1.3` — Addressed Comp Off rollup safety (`!anyShiftPresent`), timezone/DST-aware overnight overlap validation, and multi-shift absence/regularization/report parity.
- `v1.4` — Reconciled stored vs display status for worked weekly offs, made per-shift absence processing independent of later shifts, defined multi-shift aggregation, bounded overlap validation, `MAX_SHIFTS_PER_EMPLOYEE_PER_DAY = 3`, and transaction bounds.
- `v1.5` — Reconciled bounded overlap date set with recurring DST transitions and tzdb rule changes, defined mixed `workingHourThresholds.enabled` & optional `dayWorkingHourThresholds` behavior, corrected Section 5.4 read-count arithmetic, and introduced monotonic `nextBreakSeq`.
- `v1.6` — Removed silent 60-date overlap truncation, specified all three day-level threshold outcomes, introduced `effectiveToSortKey`, and made `idempotencyKey` mandatory with durable `break_requests`.
- `v1.7` — Added canonical request payload SHA-256 fingerprinting & strict `idempotencyKey` format, explicit Comp Off canonical rollup `checkIn`/`checkOut`/`workingMinutes`, pre-tx historical assignment lookup (`<= 17` Tx reads), corrected `break_requests` Firestore rule, and Paid Half-Day Leave anti-double-payment rules.
- `v1.8` — Included `breakOutAtMs`/`breakInAtMs` (1ms integer precision) and normalized `location` in versioned (`v1:`) break idempotency fingerprints; added fail-closed `200`-doc historical assignment bound, legacy/null `effectiveToSortKey` fallback, and mandatory pre-activation backfill.
- `v1.9` — Replaced `lastShiftAssignmentUpdatedAt` with monotonic integer `shiftAssignmentRevision` and added strict pre-canonicalization location validation.
- `v2.0` — Defined single transactional revision protocol (`mutateShiftAssignmentsInTx`), bounded resumable backfill with verification gate, and mandatory validation of any supplied location.
- `v2.1` — Separated Office geofence enforcement from field-work authorization (`locationType: 'Office'` always enforces Office geofence when enabled; field-work never bypasses Office geofence), defined server-resolved `allowedLocationModes` policy (`403` on unauthorized mode), aligned mandatory/optional omission rules with `geofenceEnabled` and `allowRestrictedFieldWork`, and added all seven location authorization & idempotency acceptance tests.

**Baseline:** Phase A Attendance Audit + B5.2 Leave Policy Engine + `AGENTS.md` + `ATOMSI_ENGINEERING_GOVERNANCE_AND_QUALITY_FRAMEWORK.md`

> [!IMPORTANT]
> **Design Separation:** This document clearly distinguishes **Existing Controls** (verified in the repository today) from **Proposed v2.1 Changes**. **MSIR** is treated strictly as one configurable tenant — never as platform defaults. **B5.2 Leave Policy Engine** and **Comp Off (`api/attendance/comp-off.ts`, `comp_off_ledger`, `comp_off_payouts`)** remain decoupled and unchanged.

---

## 1. Executive Summary: Existing Controls vs Confirmed v2.1 Changes

| Area | Existing Controls (Verified in Repo) | Confirmed v2.1 Architecture (Proposed Changes) |
|---|---|---|
| **Tenant Defaults (Zero Hardcoding)** | `punch.ts` (`DEFAULT_OFFICE` Chromepet), `action.ts`/`comp-off.ts` (`DEFAULT_HOLIDAYS_SET`), `ReportsPage.tsx` (`ALL_CALIBRATION_DEPARTMENT_NAMES`), and `09:00–17:30` shift fallbacks exist in shared code. | **Zero MSIR, Chennai, `09:00–17:30`, or `DEFAULT_HOLIDAYS_SET` defaults in shared logic.** New tenants start with `holidays: []` and require explicit Admin shift/office configuration before punch-in/absence runs execute. |
| **Late Arrival & Thresholds** | `punch.ts` marks `'Half Day Leave'` past `graceCutoffMinutes`; `attendanceStatusEngine.ts` marks `'Half Day'`; `monthlyAttendanceReport.ts` counts `'Late'` as full-day `Present`. | **Confirmed:** Lateness is strictly a reporting flag (`isLate: true`, `lateMinutes`). **`fallbackHalfDayWhenThresholdsDisabled` is removed.** Working-hour thresholds determine `Present`/`Half Day`/`Absent`; when disabled, valid completed punches resolve to `Present` (subject only to `earlyDeparturePolicy`). |
| **Early Departure** | Not implemented anywhere. | **Confirmed:** `earlyDeparturePolicy.mode = 'flag_only'` by default; each tenant may optionally configure `'half_day'` treatment. |
| **Weekly-Off & Comp Off Compatibility** | `api/attendance/comp-off.ts` reads `attendance/${empId}_${date}` and requires `attData.status === 'Present'`, valid `checkIn`/`checkOut` (`!== '-'`), `!attData.isIncomplete`, `dow in weeklyOffDays`, and `!holidays.has(date)`. | **Comp Off API & ledger remain 100% unchanged.** Finalized canonical rollup sets `status: 'Present'`, `isIncomplete: false`, `checkIn` (earliest shift), `checkOut` (latest shift), and `workingMinutes` (sum); incomplete/invalid shifts set `status: 'Incomplete'` / aggregate non-`Present`. Display maps to `Weekly Off – Pending Approval / Approved / Rejected`. |
| **Per-Shift Absence Processing** | `_absenceProcessor.ts` uses one company-wide `cutoffMinutes` and writes `${empId}_${targetDate}`. | **Independent per-shift absence eligibility:** earlier shift past cutoff marks `Absent` even if later shift is open/before cutoff; checks previous-day overnight open punches; daily finalization remains separate. |
| **Day-Level Thresholds & Paid Half-Day Leave** | Single-shift only (`${empId}_${date}`). | **`MAX_SHIFTS_PER_EMPLOYEE_PER_DAY = 3`.** Full day, half day, and below half-day (`Absent`) outcomes defined; Paid Half-Day Leave + `Present`/`Half Day`/`Absent` capped at `payableDays <= 1` (zero double payment) with `payableDays + lossOfPayDays === 1`. |
| **Overlap Validation & Runtime Guard** | Inline `policyVersions[]` on `settings/attendance`; no multi-shift overlap check. | **No silent date truncation** (fails closed `400` if `> 64` check dates); assignment-time checks cover a 2-year DST lookahead without claiming infinite future immunity, while **runtime check-in/loader** blocks any future DST/tzdb overlap (`409`). |
| **Revision Protocol & Resumable Backfill** | `action.ts` reads single `${empId}_${regDate}`. | Single transactional protocol `mutateShiftAssignmentsInTx` (`0 -> 1 -> 2` safe concurrent init, zero legacy bypass); **bounded resumable backfill** (`BATCH_SIZE = 20`, atomic per-employee Tx, verified completion flag before indexed use, safe fallback while incomplete). |
| **Location Authorization & Break Fingerprint** | `punch.ts` validates GPS & `locationType` for check-in/out; no break tracking. | **Separated Office geofence vs server-resolved `allowedLocationModes`** (field-work never bypasses Office geofence); unauthorized modes return `403` before fingerprinting; any supplied `location` is always validated even when optional; `v1:` SHA-256 fingerprint uses server-validated canonical mode. |

---

## 2. Component & Data-Flow Diagrams

### 2.1 Component Architecture
```mermaid
flowchart TB
  subgraph UI["Frontend Portals (React + B3 Design System)"]
    AdminUI["SettingsPage: Attendance Policy & Shifts"]
    EmpAssign["EmployeeManagementPage: Multi-Shift Assignments (Max 3/day)"]
    PunchUI["AttendanceCard & AttendanceContext (Mandatory idempotencyKey)"]
    RegUI["RegularizationModal & AdminApprovalsPage (shiftId-aware)"]
    ReportsUI["EmployeeCalendar, ReportsPage & MonthlyReport (CSV/XLSX)"]
  end

  subgraph Loaders["Policy & Data Loaders (Firestore Access Layer Only)"]
    PolicyLoader["loadEffectiveAttendancePolicy(db, companyId, shiftDate)<br/>loadEmployeeShiftsForDate(db, companyId, empId, shiftDate) + Runtime Overlap Guard"]
  end

  subgraph Pure["Pure Authoritative Engine (src/utils/attendanceStatusEngine.ts)"]
    Resolver["resolveShiftAttendance(...) & resolveDailyAttendanceStatus(...)<br/>Numeric payableDays/lossOfPayDays (<= 1.0 Cap) + Day-Level Thresholds"]
  end

  subgraph API["Multiplexed Vercel APIs (Within 12/12 Limit)"]
    SettingsAPI["api/admin/settings.ts?op=attendance-policy"]
    PunchAPI["api/attendance/punch.ts<br/>(server-resolved allowedLocationModes + Office geofence + v1 fingerprint)"]
    ApprovalAPI["api/approvals/action.ts<br/>(fail-closed pre-tx scan + shiftAssignmentRevision check -> <=17R/<=5W Tx)"]
    CompOffAPI["api/attendance/comp-off.ts (UNCHANGED)"]
  end

  subgraph FS["Firestore (companies/{companyId}/...)"]
    PolicyVer["settings/attendance_policy/versions/{APV_YYYY-MM-DD_SEQ}<br/>+ counters/{YYYY-MM-DD} + settings/attendance_migration"]
    SettingsPtr["settings/attendance_policy (Active Pointer)"]
    ShiftDocs["employees/{empId} (shiftAssignmentRevision, allowedLocationModes) + shift_assignments/{assignId}"]
    AttDocs["attendance/{empId}_{shiftDate} (Single or Rollup)<br/>attendance/{empId}_{shiftDate}__{shiftId} + break_requests/{idempotencyKey}"]
    OTDocs["overtime_requests/{id}"]
  end

  AdminUI --> SettingsAPI --> PolicyVer
  SettingsAPI --> SettingsPtr
  EmpAssign --> ShiftDocs
  PunchUI --> PunchAPI --> PolicyLoader --> Resolver
  ApprovalAPI --> PolicyLoader
  ReportsUI --> PolicyLoader
  PunchAPI --> AttDocs
  ApprovalAPI --> AttDocs
  ApprovalAPI --> OTDocs
  CompOffAPI -. "Reads attendance/{empId}_{shiftDate} (status='Present', Unchanged)" .-> AttDocs
```

### 2.2 Multi-Shift Weekly Off, Independent Absence & Comp Off Rollup Flow
```mermaid
sequenceDiagram
  participant Emp as Employee (Sunday: S1 06:00-14:00, S2 14:00-22:00)
  participant Punch as api/attendance/punch.ts
  participant Abs as _absenceProcessor.ts
  participant CompOff as api/attendance/comp-off.ts (UNCHANGED)
  participant DB as Firestore (attendance)

  Note over Emp,DB: S1 Complete (06:00-14:00), S2 Not Yet Started (14:00-22:00)
  Emp->>Punch: check-out S1 -> S1 stored status="Present"
  Punch->>DB: Write EMP1_2027-02-07__S1 (Present)
  Punch->>DB: Sync Rollup EMP1_2027-02-07 -> stored status="Incomplete", isIncomplete=true, checkOut=null
  Note over CompOff,DB: Comp Off blocked while S2 is unfinalized

  Note over Abs,DB: Absence Processor runs at 15:00 on working day
  Abs->>DB: S1 cutoff passed (14:30) -> S1 already Present; S2 before cutoff (22:30) -> skip S2 only

  Note over Emp,DB: S2 Complete (14:00-22:00) on Sunday Weekly Off
  Emp->>Punch: check-out S2 -> S2 stored status="Present"
  Punch->>DB: Update EMP1_2027-02-07__S2 (Present)
  Punch->>DB: Sync Rollup EMP1_2027-02-07 -> status="Present", isIncomplete=false, checkIn="06:00 AM", checkOut="10:00 PM", workingMinutes=960
  CompOff->>DB: Reads EMP1_2027-02-07 (status="Present", valid checkIn/checkOut, !isIncomplete) -> Comp Off allowed
```

---

## 3. Concurrency-Safe Policy Versioning & Effective-Date Rules

1. **Deterministic Immutable Version IDs (`APV_${effectiveFrom}_${seq}`):**
   - Format: `APV_${effectiveFrom}_${seq}` where `seq` is 3-digit zero-padded (`001`, `002`, ...), e.g., `APV_2027-01-01_001`.
   - **Strict Immutability:** Published versions in `settings/attendance_policy/versions/{versionId}` are **never** overwritten or deleted (`allow create, update, delete: if false;` in `firestore.rules`).
2. **Atomic Sequence-Counter Transaction (Concurrency-Safe):**
   - Maintain a dedicated counter document per `effectiveFrom` at `companies/{companyId}/settings/attendance_policy/counters/{effectiveFrom}` with schema `{ effectiveFrom: string, lastSeq: number, updatedAt: string, updatedBy: string }`.
   - Every policy publish runs inside `db.runTransaction(async (tx) => ...)`:
     1. Read `pointerRef` (`settings/attendance_policy`) and `counterRef` (`counters/${effectiveFrom}`), plus bounded non-expired `shift_assignments` if shifts are modified/removed.
     2. **Optimistic Concurrency Guard:** If `expectedActiveVersionId` is supplied and `pointerSnap.exists && pointerSnap.data().activeVersionId !== expectedActiveVersionId`, abort with **HTTP `409 Conflict`** (`POLICY_VERSION_CONFLICT`).
     3. Compute `nextSeq = (counterSnap.exists ? Number(counterSnap.data().lastSeq || 0) : 0) + 1` and `versionId = APV_${effectiveFrom}_${String(nextSeq).padStart(3, '0')}`.
     4. Atomically execute `tx.set(counterRef, ...)`, `tx.create(versionRef, newVersionDoc)`, and `tx.set(pointerRef, ...)`.
   - **Retry & Conflict Behaviour:** Firestore SDK retries `ABORTED`/contention up to **5 attempts**; if `tx.create(versionRef)` raises `ALREADY_EXISTS`, abort without overwriting and return **HTTP `409 Conflict`** (`VERSION_ALREADY_EXISTS`).
3. **Historical Policy Resolution & Assignment Compatibility on Policy Change:**
   - **Historical Resolution:** For any `shiftDate`, `loadEffectiveAttendancePolicy` selects the version where `effectiveFrom <= shiftDate` ordered by `(effectiveFrom DESC, sequenceNumber DESC, createdAt DESC)` (falling back to legacy `settings/attendance.policyVersions[]` / `attendance_policy_archive_<year>` for pre-v2.1 dates).
   - **Active Assignment Validation on Policy Publish:** When a new policy version (`effectiveFrom = E`) modifies shift boundaries or removes a `shiftId`, reject (`400` `SHIFT_IN_USE_BY_ACTIVE_ASSIGNMENTS`) if any non-expired assignment (`effectiveToSortKey >= E`) references a removed `shiftId`, and re-run the overlap validator (Section 4.2) for non-expired multi-shift assignments (`400` on overlap).
4. **Publication Validation Rules:** Reject invalid `YYYY-MM-DD`, `changeReason.length < 5`, unconfirmed retroactive `effectiveFrom < companyToday`, `shifts.length < 1`, or missing `defaultShiftId`.

---

## 4. Shift Assignment, Overlap Validation, Break Idempotency & Overnight Model

### 4.1 Shift & Policy Schema (`companies/{companyId}/`)
1. **`settings/attendance_policy`** + **`settings/attendance_policy/versions/{versionId}`**:
   - `companyId`, `versionId`, `sequenceNumber`, `effectiveFrom`, `changeReason`, `timezone` (IANA, required), `attendanceGoLiveDate`, `attendanceCycleStartDay` (`1..31`).
   - `allowMultipleShiftsPerDay: boolean` (default `false`), `maxShiftsPerEmployeePerDay: number` (`1..3`, default `1` when `allowMultipleShiftsPerDay === false`, hard cap **`MAX_SHIFTS_PER_EMPLOYEE_PER_DAY = 3`**), `defaultShiftId: string`, `shifts: AttendanceShiftDefinition[]`.
   - `dayWorkingHourThresholds?: { enabled: boolean; fullDayMinMinutes: number; halfDayMinMinutes: number }` (`halfDayMinMinutes <= fullDayMinMinutes`).
   - `weeklyOffDays: number[]` (`0..6`), `holidays: CompanyHolidayConfig[]` (new tenants start with `[]`).
   - `absenceProcessingDelayMinutes` (`0..240`), `autoCheckout: boolean`.
   - `geofencePolicy`: `{ officeLatitude, officeLongitude, officeAddress, geofenceRadiusMeters, maxGpsAccuracyMeters, enforceOfficeGeofence: boolean, allowRestrictedFieldWork: boolean, defaultAllowedLocationModes: LocationType[] }` (zero Chromepet fallback; `defaultAllowedLocationModes` defaults to `['Office']`).
   - `latePolicy`: `{ countTowardsReporting: boolean }` (**`fallbackHalfDayWhenThresholdsDisabled` removed**).
   - `earlyDeparturePolicy`: `{ enabled: boolean; mode: 'flag_only' | 'half_day'; toleranceMinutes: number }` (default `mode: 'flag_only'`).
2. **`AttendanceShiftDefinition`:**
   - `shiftId`, `code`, `name`, `startTime` (`HH:mm`), `endTime` (`HH:mm`), `isOvernight: boolean`, `maxShiftDurationMinutes` (`<= 960`, 16h hard cap).
   - `gracePeriodMinutes` (`0..180`), `workingHourThresholds`: `{ enabled: boolean; fullDayMinMinutes: number; halfDayMinMinutes: number }`.
   - `breakPolicy`: `{ mode: 'none' | 'auto_deduct' | 'punch_tracked'; unpaidBreakMinutes: number; minShiftMinutesForBreak: number; maxBreaksPerShift: number | null; requireLocationOnBreak: boolean }`.
   - `overtimePolicy`: `{ enabled: boolean; minOvertimeMinutes: number; roundingMinutes: number; maxDailyOvertimeMinutes: number | null; requiresApproval: boolean }`.
   - `allowedLocationModesOverride?: LocationType[] | null` (optional shift-level restriction/override).

### 4.2 Multi-Shift Assignments, Transactional Revision Protocol & Overlap Validation
- **Assignment Schema (`employees/{empId}/shift_assignments/{assignId}`):**
  - `assignmentId`, `companyId`, `employeeId`, `shiftId`, `effectiveFrom` (`YYYY-MM-DD`), `effectiveTo` (`YYYY-MM-DD | null`), **`effectiveToSortKey: string`** (`effectiveTo ?? '9999-12-31'`, non-null `YYYY-MM-DD`), `slotOrder` (`1..3`), `createdAt`, `createdBy`.
- **Single Transactional Revision Protocol (`mutateShiftAssignmentsInTx`):**
  - Missing/unset `employees/{empId}.shiftAssignmentRevision` is read deterministically via `readShiftAssignmentRevision(empData)` (`typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0`).
  - `firestore.rules` denies all client writes (`allow write: if false`). Every backend writer (create, update, delete/end, and `effectiveToSortKey` backfill) **must** call `mutateShiftAssignmentsInTx(tx, employeeRef, ...)` inside `db.runTransaction` — zero legacy writer bypass.
  - **Concurrent First-Time Initialization:** Two concurrent writers on a legacy employee both read `0`; Writer 1 commits `1`; Writer 2 gets Firestore `ABORTED`, retries, reads `1`, and commits `2`.
  - Current-date cap: `MAX_NON_EXPIRED_ASSIGNMENTS_PER_EMPLOYEE = 10` for `effectiveToSortKey >= companyToday`.
- **Single-Shift vs Multi-Shift:** Single-shift writes `${employeeId}_${shiftDate}`; multi-shift enforces `<= maxShiftsPerEmployeePerDay <= 3` active assignments on any date and writes `${employeeId}_${shiftDate}__${shiftId}`.
- **Assignment-Time Overlap Validation vs Runtime Protection:**
  1. **Intersection Window:** `winStart = max(fromA, fromB)`, `winEnd = min(toA ?? '9999-12-31', toB ?? '9999-12-31')`. Disjoint if `addCalendarDays(winEnd, 1) < winStart`. Reject (`400`) if `A.shiftId === B.shiftId` and `winStart <= winEnd`.
  2. **Phase A — Static Baseline Check (O(1)):** Canonical constant-offset 48h timeline (`D` and `D+1`, including `D-1` overnight carryover). Reject (`400`) on any baseline overlap.
  3. **Phase B — Assignment-Time Boundary & 2-Year DST Lookahead (Zero Silent Truncation):** Collect `{ winStart - 1, winStart, winStart + 1 }`, finite `{ winEnd - 1, winEnd, winEnd + 1 }`, first month-boundary pair, plus `{ dstDate - 1, dstDate, dstDate + 1 }` for DST transitions in `[winStart - 1, min(addCalendarDays(winEnd, 1), addCalendarDays(winStart, 731))]`. If `CheckDates.size > 64`, fail closed (**`400` `OVERLAP_CHECK_HORIZON_EXCEEDED`**) without silent truncation. Assignment-time validation does **not** claim infinite future overlap immunity beyond 2 years or after future tzdb changes.
  4. **Exact UTC Epoch Interval Check:** `resolveZonedDateTimeToEpochMs` handles spring-forward gaps (`'later'`) and fall-back folds (`'earlier'`/`'later'`), rejecting `endUtcMs <= startUtcMs`, elapsed `> maxShiftDurationMinutes * 60000`, or `Math.max(startA_UtcMs, startB_UtcMs) < Math.min(endA_UtcMs, endB_UtcMs)`.
  5. **Authoritative Runtime Protection:** Attendance docs snapshot `shiftStartUtcMs`, `shiftEndUtcMs`, and `timezone` at punch/regularization time. At runtime (`loadEmployeeShiftsForDate` and `punch.ts`), exact `[startUtcMs, endUtcMs)` intervals are re-checked for `shiftDate`; if a future DST/tzdb shift causes a runtime overlap, overlapping punch-in is blocked (`409` `TZDB_SHIFT_OVERLAP_CONFLICT`) with a `TZDB_SHIFT_OVERLAP_WARNING` audit log.

### 4.3 `punch_tracked` Break Safeguards, Location Authorization & Durable Idempotency
- **Attendance Document Break Fields:** `nextBreakSeq: number` (default `1`), `breaks: AttendanceBreakEvent[]` (default `[]`), `activeBreakId: string | null`, `totalBreakMinutes: number`.
- **Allowed `idempotencyKey` Format:** Mandatory on `break_start` and `break_end`; must match **`^[A-Za-z0-9_-]{8,64}$`** (else **`400` `INVALID_IDEMPOTENCY_KEY`**).
- **Server-Side Location Authorization & Validation (Strictly Separated from Field-Work Authorization):**
  1. **Server-Side Allowed-Location-Mode Policy (`resolveAuthorizedLocationPolicy`):**
     - Server resolves `allowedLocationModes: Set<LocationType>` from `(policy.geofencePolicy, shift, empData)`:
       - Base modes: `policy.geofencePolicy.defaultAllowedLocationModes` (default `['Office']`).
       - Employee-specific modes: if `Array.isArray(empData.allowedLocationModes)` is configured, use that explicit list (e.g., `['Office', 'Client On-Site']` grants `Client On-Site` without granting `'Work From Home'`). Otherwise, if `empData.fieldWorkAuthorized === true` or `policy.geofencePolicy.allowRestrictedFieldWork === true`, add the tenant's configured restricted field modes (never trusting client-supplied `locationType` as proof of authorization).
       - If `shift.allowedLocationModesOverride` is set, intersect with the shift's permitted modes.
     - Separately, server resolves **`officeGeofenceEnforced: boolean`**:
       - `officeGeofenceEnforced = (policy.geofencePolicy.enforceOfficeGeofence !== false) && (empData.geofenceEnabled !== false)`.
       - **Critical Separation:** `fieldWorkAuthorized` and `allowRestrictedFieldWork` **NEVER** disable `officeGeofenceEnforced`. Whenever `locationType === 'Office'` and `officeGeofenceEnforced === true`, the Office geofence radius **must** be enforced.
  2. **Mandatory vs Optional Location Rules:**
     - `isLocationRequired = (shift.breakPolicy.requireLocationOnBreak === true) && (empData.geofenceEnabled !== false)`.
     - **If `isLocationRequired === true`:** `location` must be a non-null plain object; missing/`null` -> **`400` `MISSING_REQUIRED_LOCATION`**.
     - **If `isLocationRequired === false`** (i.e. `requireLocationOnBreak === false` OR `empData.geofenceEnabled === false`): `location` may be omitted/`null` (`location: null` in canonical payload). **However, any supplied non-null `location` MUST always undergo full validation, mode authorization, and geofence checks.**
  3. **Pre-Canonicalization Coordinate & Syntax Validation (`400` `INVALID_BREAK_LOCATION`):**
     - Non-null `location` must be a plain object with finite numeric `lat` in **`[-90, 90]`**, finite numeric `lng` in **`[-180, 180]`**, finite numeric `accuracy` in **`[1, maxGpsAccuracyMeters]`** (tenant `geofencePolicy.maxGpsAccuracyMeters`, capped at `5000`m sanity bound), and `locationType` in `{'Office', 'Client On-Site', 'Field Work', 'Work From Home'}`. Contradictory/malformed fields (e.g., partial `{ lat }` without `lng`, `NaN`, strings, out-of-range) fail with `400` **before** authorization or fingerprinting.
  4. **Server Mode Authorization & Office Geofence Enforcement (`403`):**
     - If `!allowedLocationModes.has(locationType)` -> reject with **`403` `UNAUTHORIZED_LOCATION_TYPE`** (never trust client `locationType`).
     - If `locationType === 'Office'` and `officeGeofenceEnforced === true` and `distanceMeters(lat, lng, officeLat, officeLng) > geofenceRadiusMeters` -> reject with **`403` `OUTSIDE_GEOFENCE`** (even if employee is field-work-authorized!).
     - Only after passing validation & authorization does the server emit `authorizedLocationMode = locationType` for canonicalization.
  5. **Deterministic Normalization:** `normalizeCoord = (n) => { const r = Number(n.toFixed(6)); return Object.is(r, -0) ? 0 : r; }`, `accuracyMeters: Math.round(accuracy)`, `locationType: authorizedLocationMode`.
- **Canonical Request Payload Fingerprint (`fingerprintVersion: 'v1'`):**
  - **Timestamp Precision:** Integer UTC epoch milliseconds (`Number.isSafeInteger`, 1ms precision; non-integer/NaN rejected with `400`). Includes `breakOutAtMs` for `break_start` and `breakInAtMs` for `break_end`.
  - **Canonical Object (lexicographically sorted keys, `undefined` omitted, volatile transport headers excluded):**
    ```ts
    canonicalPayload = {
      action,                          // 'break_start' | 'break_end'
      ...(action === 'break_start' ? { breakOutAtMs } : { breakInAtMs }),
      date: resolvedShiftDate,         // 'YYYY-MM-DD'
      fingerprintVersion: 'v1',
      location: normalizedLocationOrNull, // uses server-validated authorizedLocationMode
      shiftId: resolvedShiftId,
    };
    payloadFingerprint = `v1:${sha256Hex(canonicalJsonStringify(canonicalPayload))}`;
    ```
- **Durable Idempotency Subcollection (`attendance/{attDocId}/break_requests/{idempotencyKey}`):**
  - Stores `{ idempotencyKey, companyId, employeeId, action, shiftId, fingerprintVersion: 'v1', payloadFingerprint, breakId, responseSnapshot, createdAt }`.
  - **Atomic Duplicate, Delayed & Concurrent Retry Rules:**
    1. **Authorize & Validate First:** Steps 1–4 above run **before** fingerprinting/idempotency lookup so unauthorized or invalid retries can never bypass security checks or abuse idempotency keys.
    2. **Phase 1 Read:** Inside `db.runTransaction`, read `attRef` and `idemRef = attRef.collection('break_requests').doc(idempotencyKey)`.
    3. **Duplicate / Delayed Retry:** If `idemSnap.exists`: compare `action`, `shiftId`, `fingerprintVersion`, and `payloadFingerprint`. If **any** differs -> **`409` `IDEMPOTENCY_KEY_PAYLOAD_MISMATCH`**; if identical -> return **`200`** with `responseSnapshot` without creating another break or advancing `nextBreakSeq`.
    4. **Concurrent Retries:** First commit creates `break_requests/${idempotencyKey}` (`tx.create`) and increments `nextBreakSeq`; concurrent identical retry aborts, re-runs, reads `idemSnap.exists === true`, and returns the exact `200` snapshot. Distinct concurrent requests serialize on `attRef` (`409` `BREAK_ALREADY_OPEN` / `NO_OPEN_BREAK`).
    5. **Monotonic & Immutable `breakId`:** Assigned as `BRK_${doc.nextBreakSeq}` with `nextBreakSeq += 1` inside the same transaction.
- **Chronological, Shift-Boundary & Max-Duration Validation:**
  - `maxShiftEndUtcMs = checkInTimestampMs + shift.maxShiftDurationMinutes * 60000`.
  - `break_start`: open shift required, `activeBreakId === null`, `breakOutAtMs >= checkInTimestampMs`, `<= maxShiftEndUtcMs`, and `>= lastBreak.breakInAtMs`.
  - `break_end`: `activeBreakId !== null`, `breakInAtMs >= activeBreak.breakOutAtMs`, and `<= maxShiftEndUtcMs`.
  - `check-out`: blocked (`409` `OPEN_BREAK_MUST_END_BEFORE_CHECKOUT`) if `activeBreakId !== null`; requires `checkOutTimestampMs >= lastBreak.breakInAtMs` and `<= maxShiftEndUtcMs`.
  - **Regularization & Missing Break-In:** Any `open` break resolves shift to `Incomplete`; regularization enforces `checkInTimestampMs <= break_i.breakOutAtMs <= break_i.breakInAtMs <= checkOutTimestampMs <= maxShiftEndUtcMs` and chronological non-overlap.
- **Net Working-Time:** `netWorkedMinutes = Math.max(0, grossWorkedMinutes - deductedBreakMinutes)`.

### 4.4 Overnight Shift Duration Cap & Open-Punch Lookup
- `MAX_SHIFT_DURATION_MINUTES = 960` (16h) enforced on policy save and check-out recovery. On `check-out` / `break_start` / `break_end`, `punch.ts` checks `today` first, then **1 calendar day back** (`yesterday`) for an open overnight punch within `maxShiftDurationMinutes` (else `409`, requires Regularization).

---

## 5. Multi-Shift Thresholds, Absence Processing, Historical Queries & Numeric Contract

### 5.1 Numeric `payableDays` / `lossOfPayDays` Contract & `isPaidDay` Compatibility
- Every daily resolution exposes numeric **`payableDays`** (`0 | 0.5 | 1`) and **`lossOfPayDays`** (`0 | 0.5 | 1`), enforcing **`0 <= payableDays <= 1`**, **`0 <= lossOfPayDays <= 1`**, and **`payableDays + lossOfPayDays <= 1`** per calendar day.
- `isPaidDay: boolean` is retained strictly as derived `payableDays > 0`.
- Summary, daily report, CSV, and XLSX derive from `payableDays` and `lossOfPayDays`; `monthlyAttendanceReport.ts` and `attendanceStatusEngine.ts` **exclude** `recordKind === 'multi_shift_rollup'` from report totals.

### 5.2 Day-Level Thresholds & Paid Half-Day Leave Anti-Double-Payment Matrix
Each assigned shift `S_i` (`1 <= i <= k <= 3`) is evaluated by `resolveShiftAttendance(...)`. Then `resolveDailyAttendanceStatus` handles:
- **Non-Finalized States:** Any shift `Incomplete` -> `Incomplete (0, 0, isDayFinalized: false)`; else any `Regularization Pending` -> `Regularization Pending (0, 0, isDayFinalized: false)`; else any `Not Marked` -> `Not Marked (0, 0, isDayFinalized: false)`.
- **Day-Level Thresholds (`dayThresholdsActive = dayWorkingHourThresholds?.enabled === true || allShiftsThresholdsEnabled`):**
  - `dayFullMin` / `dayHalfMin` come from `dayWorkingHourThresholds` (or `sum(S_i.fullDayMinMinutes)` / `sum(S_i.halfDayMinMinutes)`). Evaluate `totalNetWorkedMinutes = sum(S_i.netWorkedMinutes)`:
    1. **Full Day (`>= dayFullMin`):** Base `Present (1, 0)` (capped to `Half Day (0.5, 0.5)` if any shift is `Absent`, `Rejected`, or `earlyDeparture` half-day).
    2. **Half Day (`dayHalfMin <= total < dayFullMin`):** Base `Half Day (0.5, 0.5)`.
    3. **Below Half-Day (`< dayHalfMin`):** Base `Absent (0, 1)`.
  - When `dayThresholdsActive === false` (mixed `enabled` or all `enabled === false`): aggregate strictly from shift outcomes without summing disabled minimums (`All Present -> Present (1, 0)`; `Half Day + Present / Present + Absent / Present + Rejected / Half Day + Absent|Rejected -> Half Day (0.5, 0.5)`; `All Absent -> Absent (0, 1)`).
- **Approved Paid Half-Day Leave Interactions (Explicit Anti-Double-Payment Rule):**
  - **Approved Paid Half-Day Leave (`0.5`) + `Present` (`1.0`):** Capped at **`payableDays: 1.0, lossOfPayDays: 0`** (never `1.5`).
  - **Approved Paid Half-Day Leave (`0.5`) + `Half Day` (`0.5`):** **`payableDays: 1.0, lossOfPayDays: 0`**.
  - **Approved Paid Half-Day Leave (`0.5`) + `Absent` (`0.0`):** **`payableDays: 0.5, lossOfPayDays: 0.5`**.
  - **Approved Unpaid/LOP Half-Day Leave + `Half Day` / `Absent`:** `Half Day` -> `0.5, 0.5`; `Absent` -> `0, 1`.
  - **Approved Full-Day Leave:** Priority 4 (`Leave`: Paid `1, 0`; Unpaid `0, 1`).

### 5.3 Independent Per-Shift Absence Processing (`api/attendance/_absenceProcessor.ts`)
- Evaluates each assigned shift `S_i` on `targetDate` **independently** using `shiftAbsenceCutoffUtcMs(targetDate, S_i, policy)` (earlier shift past cutoff marks `Absent` even if later shift is before cutoff/open).
- Skips `S_i` if: before `S_i` cutoff, `S_i` already has an attendance doc (or open punch within `maxShiftDurationMinutes`), `targetDate - 1` has an overlapping open overnight punch within `maxShiftDurationMinutes`, or approved leave/regularization covers `(targetDate, S_i.shiftId)`. Daily finalization remains separate.

### 5.4 Bounded Resumable Backfill, Historical Pagination & Transaction (`api/approvals/action.ts`)
- **Bounded, Resumable `effectiveToSortKey` Backfill (`settings/attendance_migration`):**
  - State doc `companies/{companyId}/settings/attendance_migration` tracks `{ status: 'NotStarted' | 'InProgress' | 'Completed', lastEmployeeCursorId: string | null, employeesProcessed: number, assignmentsBackfilled: number, shiftAssignmentBackfillCompleted: boolean, verifiedAt: string | null }`.
  - **Bounded Batching (`BATCH_SIZE = 20` employees):** Paginates `employees` ordered by `FieldPath.documentId()` starting after `lastEmployeeCursorId`.
  - **Atomic Per-Employee Transaction:** For each employee, a Firestore transaction reads `employeeRef` and its `shift_assignments` (`<= 200` docs; fail-closed if `> 200`), updates all docs missing/null `effectiveToSortKey` (`effectiveTo ?? '9999-12-31'`), and **atomically increments `shiftAssignmentRevision`** via `mutateShiftAssignmentsInTx` in the same transaction (if `0` docs needed backfill, persists integer `shiftAssignmentRevision` if missing without spurious bump).
  - **Completion Gate & Interruption Recovery:** `shiftAssignmentBackfillCompleted` remains `false` until all employees are processed **and** a post-backfill verification scan confirms zero `shift_assignments` docs remain with missing/`null` `effectiveToSortKey`. On interruption, re-running resumes idempotently from `lastEmployeeCursorId`.
- **Regularization Safety During Incomplete Backfill & Pre-Tx Pagination:**
  - While `settings/attendance_migration.shiftAssignmentBackfillCompleted !== true` (`NotStarted` or `InProgress`), regularization **never** uses `where('effectiveToSortKey', '>=', regDate)` — it falls back to a full employee `shift_assignments` scan (`<= 200` docs, fail-closed if exceeded) so partial backfill results can never hide legacy assignments.
  - Once `shiftAssignmentBackfillCompleted === true`:
    1. Read `empSnap = await employeeRef.get()` and capture **`observedRevision = readShiftAssignmentRevision(empSnap.data())`**.
    2. Paginate `employees/{empId}/shift_assignments` with `where('effectiveToSortKey', '>=', regDate).orderBy('effectiveToSortKey', 'asc').limit(50)` across at most 4 pages (`MAX_HISTORICAL_ASSIGNMENT_SCAN = 200` docs).
    3. **Fail-Closed Overflow Probe:** If 200 docs are read and `.startAfter(lastDoc).limit(1)` finds >= 1 more matching doc, abort with **HTTP `409` `HISTORICAL_ASSIGNMENT_SCAN_LIMIT_EXCEEDED`** (never partial).
    4. Filter `effectiveFrom <= regDate` in memory to get `resolvedAssignIds` (if `> 3`, abort `409` `ACTIVE_SHIFT_LIMIT_EXCEEDED`).
- **Inside the Firestore Transaction (`<= 17` reads, `<= 5` writes):**
  - **Phase 1 — Reads:** `employeeRef` (`1`), `regRequestRef` (`1`), `leave_requests` `.limit(5)` (`<= 5`), `attendance_policy` pointer + `versions` `.limit(1)` (`2`), direct `tx.get(assignRef)` for `resolvedAssignIds` (`<= 3`), assigned shift attendance docs (`<= 3`), canonical rollup (`1`), optional `comp_off_ledger` (`<= 1`) -> **`<= 17` reads total**.
  - **Monotonic Revision Check:** Compare `readShiftAssignmentRevision(freshEmp.data()) === observedRevision` (else **`409` `SHIFT_ASSIGNMENTS_MODIFIED_RETRY`**).
  - **Phase 2 — Pure Computation:** Validate partial-punch/break rules and recalculate `netWorkedMinutes`, `isLate`, `payableDays`, `lossOfPayDays`, and day aggregate.
  - **Phase 3 — All Writes Last (`<= 5` writes):** `regRequestRef` (`1`), shift doc (`1`), canonical rollup (`1`), `audit_logs` (`1`), `notifications` (`1`).

### 5.5 Reconciled Status Precedence (Stored vs Display)
1. **Out of Employment / Future** -> `Upcoming` / `N/A` (`0, 0`).
2. **Weekly Off** (`dow in weeklyOffDays`, not holiday) -> Unworked: `Weekend` (`1, 0`). Worked: `Incomplete` (`0, 0`) if any shift incomplete; else stored `status === 'Present'` maps to `Weekly Off – Approved` (`comp_off_ledger` in `['Available','Used','Paid','Expired']`), `Weekly Off – Rejected` (`Rejected`), or `Weekly Off – Pending Approval` (`1, 0`, OT disallowed).
3. **Holiday** (`shiftDate in holidays`) -> `Holiday` (`1, 0`). **Comp Off NOT eligible on holidays**; OT follows tenant `overtimePolicy`.
4. **Approved Full-Day Leave** (`days >= 1`) -> `Leave` (Paid `1, 0`; Unpaid `0, 1`).
5. **Single Punch / Unclosed Break on any shift** -> `Incomplete` (`0, 0`).
6. **Approved Regularization or Valid Completed Punches** -> **Working-Hour Rules** (Section 5.2; `isLate` preserved).
7. **Pending Regularization** (no valid punches) -> `Regularization Pending` (`0, 0`).
8. **Unpunched Working Day** -> Before cutoff: `Not Marked` (`0, 0`); Past cutoff: `Absent` (`0, 1`).

---

## 6. Safe Comp Off Rollup Eligibility (Zero Changes to `comp-off.ts` & Ledger/Payout)

- **Existing Comp Off Contract Preserved Verbatim:** `api/attendance/comp-off.ts` reads `attendance/${empId}_${date}` and requires `attData.status === 'Present'`, non-empty `checkIn`, non-empty `checkOut` (`!== '-'`), `!attData.isIncomplete`, `dow in weeklyOffDays`, and `!holidaySet.has(date)`.
- **Explicit Canonical Rollup Field Contract (`syncMultiShiftCanonicalRollup`):**
  - **All assigned shifts on Weekly Off finalized & day aggregate is `Present`:** `status: 'Present'`, `isIncomplete: false`, `checkIn` (earliest shift, non-empty), `checkOut` (latest shift, non-empty `!== '-'`), `checkInTimestampMs`, `checkOutTimestampMs`, `workingMinutes` (`sum > 0`), `recordKind: 'multi_shift_rollup'`, `sourceShiftDocIds`.
  - **Any assigned shift `Incomplete` / `Regularization Pending` / `Not Marked`:** `status: 'Incomplete'`, `isIncomplete: true`, `checkIn: earliestCheckIn || null`, `checkOut: null` -> `comp-off.ts` rejects (`400`).
  - **Any assigned shift invalid/absent/rejected (aggregate `Half Day` / `Absent`):** `status: aggregateStatus` (not `'Present'`), `isIncomplete: false` -> `comp-off.ts` rejects (`400`).
- **No-Double-Benefit Guard (Weekly Offs Only):** `dow in weeklyOffDays && !isHoliday` forces `overtimeMinutes = 0` (`COMP_OFF_ELIGIBLE_NO_DOUBLE_BENEFIT`).

---

## 7. MSIR Tenant Migration, Validation & Rollback

1. **MSIR Migration & Resumable Backfill:** Inspect `companies/MSIR/settings/attendance`; seed `counters/${effectiveFrom}` (`lastSeq: 1`) and `versions/APV_${effectiveFrom}_001` (`GEN` shift `09:00–17:30`, `maxShiftsPerEmployeePerDay: 1`) preserving MSIR coordinates, weekly offs, and holidays inside MSIR's doc; execute resumable `effectiveToSortKey` + `shiftAssignmentRevision` backfill (`settings/attendance_migration.shiftAssignmentBackfillCompleted = true` only after verification); remove `DEFAULT_OFFICE`, `DEFAULT_HOLIDAYS_SET`, and `'09:00–17:30'` from shared code.
2. **Validation & Rollback:** Reject invalid `HH:mm`, `maxShiftDurationMinutes > 960`, `halfDayMinMinutes > fullDayMinMinutes`, `maxShiftsPerEmployeePerDay > 3`, `> 10` non-expired assignments, `> 64` overlap check dates (`OVERLAP_CHECK_HORIZON_EXCEEDED`), overlapping shifts (`400`), invalid/missing `idempotencyKey` (`400`), invalid/missing-required/contradictory location (`400` `INVALID_BREAK_LOCATION` / `MISSING_REQUIRED_LOCATION`), unauthorized `locationType` / Office geofence violation (`403` `UNAUTHORIZED_LOCATION_TYPE` / `OUTSIDE_GEOFENCE`), non-integer break timestamps (`400`), stale `expectedActiveVersionId` / payload fingerprint mismatch / `> 200`-doc scan overflow / `shiftAssignmentRevision` drift (`409`), and break/check-out/tzdb state violations (`409`). Rollback publishes a corrective immutable version or repoints `activeVersionId` via Admin API + `audit_logs`.

---

## 8. Security, Rules & Implementation Roadmap

- **Firestore Security Rules (`firestore.rules` — Verified Helpers):**
  - `settings/attendance_policy`: `allow read: if isActiveMember(companyId); allow write: if false;`
  - `settings/attendance_policy/versions/{versionId}`: `allow read: if isActiveMember(companyId); allow create, update, delete: if false;`
  - `settings/attendance_policy/counters/{dateKey}`: `allow read: if isCompanyAdmin(companyId); allow write: if false;`
  - `settings/attendance_migration`: `allow read: if isCompanyAdmin(companyId); allow write: if false;`
  - `employees/{empId}/shift_assignments/{assignId}`: `allow read: if isCompanyAdmin(companyId) || (isActiveMember(companyId) && isSelf(empId)) || isAssignedManager(companyId, empId); allow write: if false;`
  - `attendance/{attDocId}/break_requests/{idempotencyKey}`: `allow read: if isCompanyAdmin(companyId) || (isActiveMember(companyId) && isSelf(resource.data.employeeId)); allow write: if false;`
  - `overtime_requests/{reqId}`: `allow read: if isCompanyAdmin(companyId) || (isActiveMember(companyId) && isSelf(resource.data.employeeId)) || isAssignedManager(companyId, resource.data.employeeId); allow write: if false;`
- **API Multiplexing (12/12 Limit Preserved):** `/api/admin/settings?op=attendance-policy`, `/api/admin/employees` (`assign_shift`), `/api/attendance/punch` (`check_in | check_out | break_start | break_end | process_absences`), `/api/approvals/action` (`decide_overtime`, `shiftId`-aware regularization).
- **Phased Roadmap:** Phase B (schema, rules, atomic version counter, MSIR migration, default removal) -> Phase C (pure engine, numeric `payableDays`/`lossOfPayDays`, day-level thresholds, anti-double-payment leave rules, CSV/XLSX parity) -> Phase D (multi-shift assignments `<= 3/day`, `mutateShiftAssignmentsInTx`, resumable `effectiveToSortKey` backfill, fail-closed historical pagination, overlap validation + runtime tzdb guard, Comp Off rollup fields, per-shift absence guards, durable `break_requests` with `v1:` fingerprint & separated Office geofence / mode authorization, overnight, OT) -> Phase E (Admin UI & full E2E suite).

---

## 9. Acceptance Criteria & Test Cases

1. **Location Authorization, Office Geofence Separation & Idempotency:**
   - **Field-work-authorized employee submitting `Office` outside geofence:** rejected (`403` `OUTSIDE_GEOFENCE`) — field-work authorization never bypasses Office geofence.
   - **Employee authorized for `Client On-Site` but not `Work From Home`:** `Work From Home` rejected (`403` `UNAUTHORIZED_LOCATION_TYPE`).
   - **Unauthorized non-office mode:** rejected (`403` `UNAUTHORIZED_LOCATION_TYPE`).
   - **Valid `Office` location inside geofence:** accepted (`200`), fingerprint contains server-validated `'Office'`.
   - **Optional omitted/`null` location:** accepted (`200`, `location: null`) **only** when `requireLocationOnBreak === false` or `geofenceEnabled === false`; rejected (`400` `MISSING_REQUIRED_LOCATION`) when required.
   - **Invalid supplied location when optional:** out-of-range/NaN/contradictory location rejected (`400` `INVALID_BREAK_LOCATION`) even when location is optional.
   - **Retries with different or unauthorized location modes:** unauthorized mode fails (`403`) before idempotency lookup; different authorized mode with same `idempotencyKey` fails (`409` `IDEMPOTENCY_KEY_PAYLOAD_MISMATCH`); normalized-equivalent retry returns `200`.
2. **Revision Initialization & Single Transactional Protocol:** Legacy employee without `shiftAssignmentRevision` initializes safely (`0 -> 1`); concurrent first-time initialization retries cleanly (`0 -> 1 -> 2`); all assignment writers (create/update/delete/backfill) increment `shiftAssignmentRevision` atomically; stale `observedRevision` in regularization aborts (`409` `SHIFT_ASSIGNMENTS_MODIFIED_RETRY`).
3. **Backfill Concurrency, Resumability & Verification Gate:** Interrupted backfill resumes from `lastEmployeeCursorId` without corrupting revisions; `shiftAssignmentBackfillCompleted` stays `false` until verified complete; regularization falls back safely to full bounded scan (`<= 200`) while incomplete and fails closed (`409`) if `> 200`.
4. **Comp Off Rollup Explicit Fields & Firestore `break_requests` Security:** Finalized Weekly Off rollup writes `status: 'Present'`, `isIncomplete: false`, non-empty `checkIn`/`checkOut` (`!== '-'`), and `workingMinutes > 0` (`comp-off.ts` unchanged); `break_requests` allows only Company Admin or `isActiveMember(companyId) && isSelf(resource.data.employeeId)`.
5. **Paid Half-Day Leave Anti-Double-Payment & Parity:** `Present` + Paid Half-Day Leave -> `1, 0` (never `1.5`); `Half Day` + Paid Half-Day Leave -> `1, 0`; `Absent` + Paid Half-Day Leave -> `0.5, 0.5`; `payableDays + lossOfPayDays === 1`. `> 64` overlap check dates fail closed (`400`); runtime tzdb overlap blocks (`409`); earlier shift marks `Absent` independently; `monthlyAttendanceReport.ts` excludes `multi_shift_rollup` and matches UI/CSV/XLSX.

---

## 10. Remaining Unresolved Business Decisions
- **None.** All business decisions and v2.1 location-authorization corrections are resolved and incorporated above.
