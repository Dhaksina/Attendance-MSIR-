import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('L5-D.4 Step 1: .animate-fade-in does not create a transform stacking context', () => {
  const css = read('src/index.css');
  const fadeBlock = css.match(/@keyframes\s+fadeIn\s*\{[\s\S]*?\n\}/);
  assert.ok(fadeBlock, '@keyframes fadeIn must exist in src/index.css');
  assert.equal(
    fadeBlock[0].includes('transform:'),
    false,
    '@keyframes fadeIn must not use transform (which traps fixed modals underneath MobileNav)'
  );
  assert.ok(fadeBlock[0].includes('opacity: 0'), 'fadeIn must preserve opacity animation');
  assert.ok(fadeBlock[0].includes('opacity: 1'), 'fadeIn must animate to opacity: 1');
});

test('L5-D.4 Step 1: ModalPortal uses createPortal to document.body with ref-counted scroll lock', () => {
  const portalSrc = read('src/components/ui/ModalPortal.tsx');
  assert.ok(portalSrc.includes('createPortal(children, document.body)'), 'ModalPortal must portal to document.body');
  assert.ok(portalSrc.includes('openPortalCount'), 'ModalPortal must ref-count nested modals');
  assert.ok(portalSrc.includes("document.body.style.overflow = 'hidden'"), 'ModalPortal must lock body scroll');
  assert.ok(
    portalSrc.includes('document.body.style.overflow = previousBodyOverflow'),
    'ModalPortal must restore body scroll on close'
  );
});

test('L5-D.4 Step 1: Every fixed inset-0 modal overlay uses ModalPortal or createPortal above MobileNav z-40', () => {
  const mobileNav = read('src/components/navigation/MobileNav.tsx');
  assert.ok(mobileNav.includes('z-40'), 'MobileNav baseline z-index is z-40');

  const modalFiles = [
    'src/components/ui/ModalShell.tsx',
    'src/components/ui/SlideOverDrawer.tsx',
    'src/components/attendance/AttendanceCalendar.tsx',
    'src/components/attendance/EmployeeMonthlyCalendarView.tsx',
    'src/components/attendance/RegularizationModal.tsx',
    'src/components/attendance/WorkingTimeline.tsx',
    'src/components/attendance/LocationMarkingModal.tsx',
    'src/components/attendance/EmployeeLocationModal.tsx',
    'src/components/settings/AttendancePolicyV2Editor.tsx',
    'src/components/common/DatabaseConfigModal.tsx',
    'src/components/common/BulkEmployeeUploadModal.tsx',
    'src/components/claims/ClaimPaymentModal.tsx',
    'src/components/claims/ClaimReviewAndHistoryModal.tsx',
    'src/components/claims/ClaimBuilderModal.tsx',
    'src/components/claims/AdvanceManagementSection.tsx',
    'src/components/employees/ShiftAssignmentsModal.tsx',
    'src/pages/MonthlyAttendanceReportPage.tsx',
    'src/pages/AdminApprovalsPage.tsx',
    'src/pages/ProfilePage.tsx',
    'src/pages/AttendanceHistoryPage.tsx',
    'src/pages/LeaveManagementPage.tsx',
    'src/pages/EmployeeManagementPage.tsx',
    'src/pages/ManagerDashboardPage.tsx',
    'src/pages/CompanyBillingPage.tsx',
  ];

  for (const rel of modalFiles) {
    const src = read(rel);
    const hasPortal = src.includes('ModalPortal') || src.includes('createPortal(');
    assert.ok(hasPortal, `${rel} must use ModalPortal or createPortal to escape parent stacking contexts`);
    assert.equal(
      /fixed inset-0 z-50\b/.test(src),
      false,
      `${rel} must use z-[60] or z-[70] above MobileNav z-40 and MobileNav alert z-50`
    );
  }
});

test('L5-D.4 Step 1 Remediation: ShiftAssignmentsModal, BulkEmployeeUploadModal & ViewEmployee support Escape, backdrop-blur/click & dialog a11y', () => {
  const shiftSrc = read('src/components/employees/ShiftAssignmentsModal.tsx');
  assert.ok(shiftSrc.includes('backdrop-blur-sm'), 'ShiftAssignmentsModal must blur underlying chrome');
  assert.ok(shiftSrc.includes("e.key === 'Escape'"), 'ShiftAssignmentsModal must dismiss on Escape');
  assert.ok(shiftSrc.includes('e.target === e.currentTarget'), 'ShiftAssignmentsModal must support backdrop click dismissal');
  assert.ok(shiftSrc.includes('role="dialog"'), 'ShiftAssignmentsModal must expose role="dialog"');

  const bulkSrc = read('src/components/common/BulkEmployeeUploadModal.tsx');
  assert.ok(bulkSrc.includes("e.key === 'Escape'"), 'BulkEmployeeUploadModal must dismiss on Escape');
  assert.ok(bulkSrc.includes('e.target === e.currentTarget'), 'BulkEmployeeUploadModal must support backdrop click dismissal');
  assert.ok(bulkSrc.includes('role="dialog"'), 'BulkEmployeeUploadModal must expose role="dialog"');

  const empSrc = read('src/pages/EmployeeManagementPage.tsx');
  assert.ok(empSrc.includes("if (e.key === 'Escape') setViewEmployee(null)"), 'View Employee modal must dismiss on Escape');
  assert.ok(empSrc.includes('if (e.target === e.currentTarget) setViewEmployee(null)'), 'View Employee modal must support backdrop click');
  assert.ok(empSrc.includes('aria-label="Close employee profile"'), 'View Employee modal close button must have aria-label');
});

test('L5-D.4 Step 1 Remediation: AdminApprovalsPage safely guards missing legacy casualLeave/sickLeave/earnedLeave objects', () => {
  const src = read('src/pages/AdminApprovalsPage.tsx');
  assert.equal(
    /empBalances\.(casualLeave|sickLeave|earnedLeave)\.available/.test(src),
    false,
    'AdminApprovalsPage must not dereference empBalances.casualLeave/sickLeave/earnedLeave without optional chaining'
  );
  assert.ok(src.includes('empBalances?.casualLeave ?? empBalances?.categories?.CL'));
  assert.ok(src.includes('empBalances?.sickLeave ?? empBalances?.categories?.SL'));
  assert.ok(src.includes('empBalances?.earnedLeave ?? empBalances?.categories?.EL'));
});

test('L5-D.4 Final Modal Fix: LeaveManagementPage Apply Leave modal supports Escape dismissal, backdrop click, ModalPortal & dialog a11y', () => {
  const src = read('src/pages/LeaveManagementPage.tsx');
  assert.match(
    src,
    /if \(!isModalOpen\) return;\s*const handleKeyDown = \(event: KeyboardEvent\) => \{\s*if \(event\.key === 'Escape' && !isSubmitting\) \{\s*setIsModalOpen\(false\);/s
  );
  assert.ok(src.includes("window.addEventListener('keydown', handleKeyDown)"));
  assert.match(
    src,
    /\{\/\* Apply Leave Modal Form \*\/\}[\s\S]*?<ModalPortal>[\s\S]*?e\.target === e\.currentTarget && !isSubmitting[\s\S]*?role="dialog"[\s\S]*?aria-modal="true"[\s\S]*?aria-labelledby="apply-leave-modal-title"[\s\S]*?max-h-\[90vh\] overflow-y-auto/
  );
});
