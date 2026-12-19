# MSIR HRMS --- Engineering Constitution

**Purpose:** These rules govern every investigation, implementation,
test, and release in the MSIR HRMS codebase. Apply them to all modules,
portals, APIs, database changes, and future development sessions.

## 1. System-wide root-cause analysis

-   Before editing, inspect the existing architecture and trace the full
    workflow.
-   Identify every affected Admin, Manager, and Employee page, API,
    Firestore collection, security rule, calculation, report, export,
    and notification.
-   Fix the underlying cause across the system; do not patch only the
    visible screen.
-   Explain the root cause and proposed scope before making changes when
    the issue has broad impact.

## 2. No one-off hardcoding

-   Never hardcode employee IDs, company IDs, manager IDs, dates, tenant
    names, or user-specific workarounds.
-   Use the authenticated company context and verified role/team
    permissions.
-   Use company policy settings (for example,
    `companies/{companyId}/settings/...`) for configurable business
    rules.
-   Defaults must be explicit, documented, safe, and applied
    consistently.

## 3. Single source of truth

-   Keep shared business rules and calculations in reusable services or
    backend modules.
-   Admin, Manager, and Employee portals must use the same authoritative
    workflows and calculations.
-   Dashboards, reports, calendars, exports, and summaries must derive
    from the same underlying records and rules.
-   Do not duplicate business logic in multiple UI components.

## 4. Database integrity and auditability

-   Preserve existing records and relationships unless an explicitly
    approved migration requires a change.
-   Use Firestore transactions or batches where multiple writes must
    succeed or fail together.
-   Enforce idempotency and duplicate protection for attendance
    decisions, leave credits, claims, payments, payouts, and other
    repeatable actions.
-   Keep an audit trail for important administrative, financial,
    permission, and policy changes.
-   Never silently overwrite, delete, or reset business data.
-   Validate data ownership and company scope on the server before
    reading or writing.

## 5. Security by default

-   Treat the frontend as untrusted. UI hiding or client-side checks are
    not authorization.
-   Verify Firebase ID tokens and relevant claims on every protected
    backend request.
-   Enforce tenant isolation, role permissions, manager team scope, and
    self-approval restrictions server-side.
-   Deny access by default in Firestore and Storage rules; grant only
    the minimum required access.
-   Never expose passwords, temporary credentials, tokens, secrets,
    private keys, or sensitive employee information in logs or
    client-readable records.
-   Do not weaken security rules to make a feature work. Fix the
    authorization design instead.

## 6. Financial accuracy and reconciliation

-   Represent money as integer paise in storage and calculations; format
    as rupees only for display.
-   Define rounding rules explicitly and apply them consistently.
-   Prevent duplicate reimbursement, overpayment, double settlement, and
    payment of expenses already settled through advances.
-   Reconcile claims, advances, adjustments, site allowances, payments,
    and outstanding balances.
-   Require appropriate authorization, reasons, and audit records for
    edits, reductions, reversals, and manual adjustments.
-   Never invent missing salary, rate, or policy values. Block the
    affected calculation with a clear explanation when required data is
    absent.

## 7. Configurable and historically correct policies

-   Do not hardcode company-specific rates, allowances, caps, holidays,
    weekly offs, deadlines, or approval settings.
-   Store configurable policies in the appropriate company settings and
    validate them on the backend.
-   Support policy effective dates where a change could affect
    historical or future calculations.
-   Historical records must retain the policy basis used at the time, or
    otherwise be reproducibly calculated using a clearly versioned
    policy.
-   A policy change must not silently rewrite previously approved or
    paid transactions.

## 8. API and application architecture

-   Inspect and reuse existing shared services, types, validators, and
    API patterns before adding new ones.
-   Keep business logic out of presentation components.
-   Validate request shape, types, ranges, ownership, state transitions,
    and authorization on the server.
-   Return consistent, actionable errors without exposing secrets or
    internal stack traces.
-   Avoid unnecessary API/function proliferation; check hosting limits
    and deployment constraints before adding endpoints.
-   Preserve compatibility where old records or clients must continue to
    work.

## 9. Reliable error handling and user feedback

-   No silent failures and no success message before the server confirms
    success.
-   Every asynchronous user action must show an appropriate loading,
    success, or failure state.
-   Prevent duplicate submissions while an operation is in progress.
-   Failed multi-step operations must not leave partial or inconsistent
    records.
-   Log enough diagnostic context to investigate failures, while
    redacting credentials and sensitive data.
-   Provide users with a clear next step when an operation cannot
    proceed.

## 10. Data migrations and backward compatibility

-   Before changing a schema, identify all readers, writers, rules,
    reports, exports, and historical records that depend on it.
-   Make migrations safe, repeatable, observable, and non-destructive.
-   Handle missing, optional, and legacy fields explicitly; do not
    assume every old record has the newest schema.
-   Never copy plaintext passwords or other insecure legacy credentials
    into the new system.
-   Back up relevant data before migrations and verify record counts and
    integrity afterward.
-   Keep legacy data archived when a fresh system is introduced unless
    deletion is separately approved.

## 11. Performance and scalability

-   Use pagination and bounded queries for growing collections.
-   Avoid loading an entire company's history when a date range or page
    is sufficient.
-   Review Firestore indexes, query patterns, read amplification, and
    function execution limits.
-   Avoid repeated reads and duplicated listeners; unsubscribe from
    listeners when no longer needed.
-   Test with realistic multi-employee and multi-company data volumes.
-   Measure before introducing caching or denormalization, and define
    how derived data stays consistent.

## 12. Consistent and accessible user experience

-   Verify workflows in Admin, Manager, and Employee portals wherever
    they are affected.
-   Check desktop, tablet, and mobile layouts.
-   Keep labels, status meanings, date/time formats, validation, and
    navigation consistent.
-   Require confirmation for destructive, irreversible, or financially
    significant actions.
-   Make permission failures and empty states understandable.
-   Do not present decorative or non-functional controls as working
    features.

## 13. Testing and acceptance

-   Automated tests are necessary but not sufficient.
-   Test the actual running application and complete end-to-end
    workflows in each affected role.
-   Cover multiple employees, managers, companies, historical and future
    dates, and boundary conditions.
-   Test authorization failures, duplicate requests, concurrency,
    missing fields, malformed input, and partial-failure scenarios.
-   Run relevant unit/integration tests, Firestore and Storage emulator
    tests, build, lint, strict TypeScript checks, security tests, and
    browser E2E tests.
-   Add regression tests for every confirmed defect.
-   Do not claim a test passed unless it was actually run; report
    skipped or blocked tests clearly.

## 14. Release, backup, and recovery

-   Never commit, push, deploy, change production rules, or modify
    production data without explicit user approval.
-   Before production changes, take and verify a restorable backup.
-   Deploy frontend, backend APIs, Firebase rules, indexes, and required
    environment variables in a coordinated sequence.
-   Confirm the target Firebase project, Vercel project, branch,
    environment, and account before any release action.
-   Maintain a tested rollback plan and post-deployment smoke-test
    checklist.
-   Do not use production as a test environment.
-   Preserve existing production data; archive rather than delete unless
    deletion is explicitly approved.

## 15. Change-control workflow

For every development task: 1. Understand the request and inspect the
current implementation. 2. Map dependencies and identify the system-wide
root cause. 3. Present the proposed solution, affected areas, risks, and
data/security implications. 4. Implement the smallest complete
system-wide fix. 5. Review the diff for unrelated changes, hardcoding,
duplicated logic, and security regressions. 6. Run the required
automated and manual role-based tests. 7. Report changed files, root
cause, behavior changes, test results, limitations, and remaining risks.
8. Wait for explicit approval before committing, pushing, deploying, or
changing production.

## 16. Project-specific policy rules

-   Follow the latest explicitly approved MSIR business policies; do not
    silently reinterpret them.
-   Keep company-specific behavior configurable and tenant-scoped.
-   For Comp Off, claims, advances, site allowances, and payments,
    preserve the approved workflow and prevent a single entitlement or
    expense from being both used and paid.
-   Ordinary attendance status alone must not be treated as proof of an
    approved onsite visit or a payable allowance.
-   When a policy is ambiguous or conflicts with statutory requirements,
    flag it for confirmation rather than inventing a rule.

## 17. Audit Evidence, Read-Only Operations and Performance Measurement

1.  **Read-only audits**
    -   When a task is explicitly designated read-only, do not modify
        source files, configuration, database records, security rules,
        indexes, environment variables or infrastructure.
    -   Do not commit, push or deploy.
    -   Produce findings and recommendations only.

2.  **Evidence-based findings**
    -   Every finding must include its severity, exact file path,
        relevant function or component, observed evidence, impact and
        recommended action.
    -   Clearly distinguish confirmed defects, potential risks,
        assumptions and recommendations.
    -   Never present estimates as measured facts.

3.  **Performance measurement**
    -   Measure or report available evidence for Firestore reads, query
        limits, pagination, listener counts, API execution time, bundle
        size and frontend rendering.
    -   Record measurement methods and limitations.
    -   Do not invent metrics when measurement is unavailable.

4.  **Safe load testing**
    -   Use isolated Firebase emulators or approved synthetic test
        environments.
    -   Never run stress or load tests against production.
    -   Never reset or delete existing emulator data without a verified
        backup and explicit approval.

5.  **Audit report quality**
    -   Include findings, evidence, severity, business impact, security
        implications, dependencies and proposed implementation order.
    -   Identify which findings require further investigation before
        implementation.
    -   Preserve historical reporting, tenant isolation and backward
        compatibility in all recommendations.

## Required completion report

Every completed task must report: - Root cause and scope. - Files and
modules changed. - Data/schema/rules impact. - Admin, Manager, and
Employee workflows manually verified. - Automated tests and commands
actually run, with pass/fail counts. - Security, performance, migration,
and compatibility risks. - Any remaining work. - Explicit confirmation
that no commit, push, deployment, or production change occurred unless
separately approved.

------------------------------------------------------------------------

**Non-negotiable:** Preserve data. Enforce security on the backend. Fix
root causes system-wide. Verify real workflows. Never release without
explicit approval.
