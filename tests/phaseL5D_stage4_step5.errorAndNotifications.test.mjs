import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('L5-D.4 Step 5: Operational catches surface actionable user-facing errors without swallowing', () => {
  const checks = [
    ['src/components/attendance/RegularizationModal.tsx', 'Unable to verify existing attendance for this date. Please retry.'],
    ['src/pages/NotificationsPage.tsx', 'Unable to mark notification as read. Please try again.'],
    ['src/pages/AdminDashboardPage.tsx', 'Unable to load recent attendance trend data. Please refresh to retry.'],
    ['src/pages/AdminApprovalsPage.tsx', 'Unable to load attendance records for Comp Off review. Please refresh to retry.'],
    ['src/pages/LeaveManagementPage.tsx', 'Unable to load leave settlement proposals. Please refresh to retry.'],
    ['src/pages/SettingsPage.tsx', 'Unable to load absence processing history. Please refresh to retry.'],
    ['src/pages/SuperAdminDashboardPage.tsx', 'Unable to load storage quota requests.'],
    ['src/components/saas/SaasBillingTabs.tsx', 'Plan comparison templates could not be loaded. Manual limits remain editable.'],
  ];

  for (const [rel, expectedMsg] of checks) {
    const src = read(rel);
    assert.ok(src.includes(expectedMsg), `${rel} must surface actionable error: ${expectedMsg}`);
  }
});

test('L5-D.4 Step 5: Best-effort cleanup failures remain non-blocking and log via console.warn without PII/secrets', () => {
  const cleanupFiles = [
    'src/services/leaveStorageService.ts',
    'src/services/claimsStorageService.ts',
    'src/components/claims/ClaimBuilderModal.tsx',
    'src/pages/LeaveManagementPage.tsx',
    'src/components/navigation/NotificationBell.tsx',
  ];

  for (const rel of cleanupFiles) {
    const src = read(rel);
    assert.equal(src.includes('.catch(() => {})'), false, `${rel} must not contain silent .catch(() => {})`);
    assert.ok(src.includes('console.warn('), `${rel} must log non-blocking cleanup warning`);
    assert.equal(/console\.warn\([^)]*(password|token|secret|email|stack)/i.test(src), false, `${rel} console.warn must not log secrets or PII`);
  }
});

test('L5-D.4 Step 5: AttendanceContext no longer seeds legacy mock initialNotifications', () => {
  const src = read('src/context/AttendanceContext.tsx');
  assert.equal(src.includes('initialNotifications'), false, 'AttendanceContext must not import or seed initialNotifications');
  assert.ok(src.includes('useState<NotificationItem[]>([])'), 'AttendanceContext notifications must initialize empty');
});

test('L5-D.4 Step 5: NotificationContext & NotificationsPage support empty state, Firestore loading, read/unread & deduplication', () => {
  const ctxSrc = read('src/context/NotificationContext.tsx');
  assert.ok(ctxSrc.includes('subscribeToRecentNotifications'), 'NotificationContext must subscribe to Firestore');
  assert.ok(ctxSrc.includes('markNotificationReadInFirestore'), 'NotificationContext must mark read in Firestore');
  assert.ok(ctxSrc.includes('seen.has(item.id)'), 'NotificationContext must deduplicate notifications by id');

  const pageSrc = read('src/pages/NotificationsPage.tsx');
  assert.ok(pageSrc.includes('useNotifications()'), 'NotificationsPage must use NotificationContext');
  assert.ok(pageSrc.includes('No notifications'), 'NotificationsPage must render empty notification state');
});
