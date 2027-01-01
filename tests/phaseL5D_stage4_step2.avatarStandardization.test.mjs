import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { createRequire } from 'node:module';

const ROOT = process.cwd();
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const require = createRequire(import.meta.url);

function loadUserAvatarModule() {
  const source = read('src/components/ui/UserAvatar.tsx');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} };
  const fn = new Function('require', 'module', 'exports', transpiled);
  fn(require, mod, mod.exports);
  return mod.exports;
}

const { isUsableAvatarSrc, computeInitials } = loadUserAvatarModule();

test('L5-D.4 Step 2: isUsableAvatarSrc validates image URLs and rejects empty/malformed/placeholder sources', () => {
  assert.equal(isUsableAvatarSrc('https://cdn.example.com/u/emp1.png'), true);
  assert.equal(isUsableAvatarSrc('http://127.0.0.1:29199/v0/b/bucket/o/avatar.jpg'), true);
  assert.equal(isUsableAvatarSrc('data:image/png;base64,iVBORw0KGgo='), true);
  assert.equal(isUsableAvatarSrc('blob:http://localhost:4200/1234-5678'), true);
  assert.equal(isUsableAvatarSrc('/uploads/avatar.webp'), true);

  assert.equal(isUsableAvatarSrc(''), false);
  assert.equal(isUsableAvatarSrc('   '), false);
  assert.equal(isUsableAvatarSrc(null), false);
  assert.equal(isUsableAvatarSrc(undefined), false);
  assert.equal(isUsableAvatarSrc('/avatar-placeholder.svg'), false);
  assert.equal(isUsableAvatarSrc('https://ui-avatars.com/api/?name=Test'), false);
  assert.equal(isUsableAvatarSrc('not-a-valid-url'), false);
  assert.equal(isUsableAvatarSrc('javascript:alert(1)'), false);
  assert.equal(isUsableAvatarSrc('data:text/html;base64,PHNjcmlwdD4='), false);
  assert.equal(isUsableAvatarSrc('//evil.example.com/x.png'), false);
});

test('L5-D.4 Step 2: computeInitials produces deterministic fallback initials', () => {
  assert.equal(computeInitials('Ajeeth Kumar'), 'AK');
  assert.equal(computeInitials('Admin'), 'AD');
  assert.equal(computeInitials('EMP_41001'), 'E4');
  assert.equal(computeInitials(''), 'U');
  assert.equal(computeInitials(null), 'U');
});

test('L5-D.4 Step 2: UserAvatar supports onError fallback, accessibility role/label, and all size classes', () => {
  const src = read('src/components/ui/UserAvatar.tsx');
  assert.ok(src.includes('onError={() => setImgFailed(true)}'));
  assert.ok(src.includes('role="img"'));
  assert.ok(src.includes('aria-label={label}'));
  for (const sz of ['xs', 'sm', 'md', 'lg', 'xl', "'2xl'"]) {
    assert.ok(src.includes(`${sz}:`), `UserAvatar must define size ${sz}`);
  }
});

test('L5-D.4 Step 2: Zero raw <img> tags render avatarUrl or avatarPreview outside UserAvatar.tsx', () => {
  const filesToCheck = [
    'src/components/attendance/EmployeeLocationModal.tsx',
    'src/components/common/BulkEmployeeUploadModal.tsx',
    'src/pages/AdminApprovalsPage.tsx',
    'src/pages/ProfilePage.tsx',
    'src/pages/EmployeeManagementPage.tsx',
    'src/pages/ManagerDashboardPage.tsx',
    'src/pages/AdminDashboardPage.tsx',
    'src/pages/SuperAdminDashboardPage.tsx',
    'src/layouts/MainLayout.tsx',
    'src/components/navigation/TopHeader.tsx',
    'src/components/navigation/Sidebar.tsx',
  ];

  for (const rel of filesToCheck) {
    const content = read(rel);
    const matches = content.match(/<img[\s\S]*?>/g) || [];
    for (const tag of matches) {
      assert.equal(
        /avatarUrl|avatarPreview/.test(tag),
        false,
        `${rel} still contains a raw <img> rendering avatarUrl/avatarPreview: ${tag}`
      );
    }
  }
});
