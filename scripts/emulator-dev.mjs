import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const WORKDIR = process.cwd();
const require = createRequire(path.join(WORKDIR, 'package.json'));
const jiti = require('jiti')(import.meta.url);

const DATA_ROOT = path.join(WORKDIR, '.emulator-data');
const CURRENT_SNAPSHOT_DIR = path.join(DATA_ROOT, 'current');
const BACKUPS_ROOT = path.join(WORKDIR, '.emulator-backups');
const LOCK_FILE = path.join(DATA_ROOT, '.emulator.lock');
const PREVIEW_PID_FILE = path.join(DATA_ROOT, '.preview.pid');
const EMULATOR_LOG = path.join(DATA_ROOT, 'emulator.log');
const PREVIEW_LOG = path.join(DATA_ROOT, 'preview.log');
const FIREBASE_DEV_CONFIG = path.join(WORKDIR, 'firebase.dev.json');

const SEED_SNAPSHOT = (process.env.B47_SEED_SNAPSHOT || '').trim();

const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'attendancemsir';
const AUTH_PORT = 29099;
const FIRESTORE_PORT = 28080;
const STORAGE_PORT = 29199;
const HUB_PORT = 4400;

function checkTcpPort(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port }, () => {
      sock.destroy();
      resolve(true);
    });
    sock.on('error', () => {
      sock.destroy();
      resolve(false);
    });
    sock.setTimeout(1200, () => {
      sock.destroy();
      resolve(false);
    });
  });
}

function isPidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readLock() {
  if (!fs.existsSync(LOCK_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
  } catch {
    return null;
  }
}

async function isEmulatorRunning() {
  const [authUp, fsUp, stUp] = await Promise.all([
    checkTcpPort(AUTH_PORT),
    checkTcpPort(FIRESTORE_PORT),
    checkTcpPort(STORAGE_PORT),
  ]);
  return {
    running: authUp && fsUp && stUp,
    anyPortOpen: authUp || fsUp || stUp,
    authUp,
    fsUp,
    stUp,
  };
}

function validateSnapshotDir(dir) {
  if (!fs.existsSync(dir)) {
    throw new Error(`Snapshot directory does not exist: ${dir}`);
  }
  const fsMeta = path.join(dir, 'firestore_export', 'firestore_export.overall_export_metadata');
  const authAccounts = path.join(dir, 'auth_export', 'accounts.json');
  if (!fs.existsSync(fsMeta)) {
    throw new Error(`Invalid snapshot (missing firestore_export metadata): ${dir}`);
  }
  if (!fs.existsSync(authAccounts)) {
    throw new Error(`Invalid snapshot (missing auth_export/accounts.json): ${dir}`);
  }
  const parsed = JSON.parse(fs.readFileSync(authAccounts, 'utf8'));
  if (!Array.isArray(parsed.users) || parsed.users.length === 0) {
    throw new Error(`Invalid snapshot (auth_export/accounts.json has 0 users): ${dir}`);
  }
  return { authUsersCount: parsed.users.length };
}

function readMeta(dir) {
  const metaPath = path.join(dir, '.b47-meta.json');
  if (!fs.existsSync(metaPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  } catch {
    return null;
  }
}

async function collectLiveVerificationCounts() {
  process.env.FIRESTORE_EMULATOR_HOST = `127.0.0.1:${FIRESTORE_PORT}`;
  process.env.FIREBASE_AUTH_EMULATOR_HOST = `127.0.0.1:${AUTH_PORT}`;
  process.env.FIREBASE_STORAGE_EMULATOR_HOST = `127.0.0.1:${STORAGE_PORT}`;
  process.env.FIREBASE_PROJECT_ID = PROJECT_ID;

  const { getAdminDb } = jiti(path.join(WORKDIR, 'api', '_lib', 'firebaseAdmin.ts'));
  const db = getAdminDb();

  const companiesSnap = await db.collection('companies').get();
  const companyIds = companiesSnap.docs.map((d) => d.id).sort();
  if (companyIds.length === 0) {
    throw new Error('Verification failed: 0 companies found in live Firestore emulator.');
  }

  const perCompany = {};
  let activeAbsenceLocks = 0;
  for (const cid of companyIds) {
    const [empSnap, attSnap, leaveSnap, claimsSnap, locksSnap] = await Promise.all([
      db.collection('companies').doc(cid).collection('employees').get(),
      db.collection('companies').doc(cid).collection('attendance').get(),
      db.collection('companies').doc(cid).collection('leave_requests').get(),
      db.collection('companies').doc(cid).collection('claims').get(),
      db.collection('companies').doc(cid).collection('absence_processing_locks').get(),
    ]);
    for (const lockDoc of locksSnap.docs) {
      const data = lockDoc.data();
      if (data.status === 'running' && (!data.expiresAtMs || data.expiresAtMs > Date.now())) {
        activeAbsenceLocks += 1;
      }
    }
    perCompany[cid] = {
      employees: empSnap.size,
      attendance: attSnap.size,
      leave_requests: leaveSnap.size,
      claims: claimsSnap.size,
    };
  }

  return {
    companiesCount: companyIds.length,
    companyIds,
    perCompany,
    activeAbsenceLocks,
  };
}

async function detectActiveHubPort() {
  for (const port of [4400, 4401, 4402]) {
    if (await checkTcpPort(port)) return port;
  }
  return null;
}

async function exportLiveEmulator(label = 'manual') {
  const status = await isEmulatorRunning();
  if (!status.running) {
    throw new Error('Cannot export: Firebase Emulator is not running on 28080/29099/29199.');
  }

  const counts = await collectLiveVerificationCounts();
  if (counts.activeAbsenceLocks > 0) {
    throw new Error(`Aborting export/restart: ${counts.activeAbsenceLocks} active absence processing lock(s) detected.`);
  }

  fs.mkdirSync(DATA_ROOT, { recursive: true });
  fs.mkdirSync(BACKUPS_ROOT, { recursive: true });

  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const tmpDir = path.join(DATA_ROOT, `.tmp-export-${ts}`);
  const backupDir = path.join(BACKUPS_ROOT, `b47-${label}-${ts}`);

  const hubPort = await detectActiveHubPort();
  const env = {
    ...process.env,
    FIREBASE_PROJECT_ID: PROJECT_ID,
    ...(hubPort ? { FIREBASE_EMULATOR_HUB: `127.0.0.1:${hubPort}` } : {}),
  };

  console.log(`[emulator-dev] Exporting live emulator state (hub: ${hubPort || 'auto'})...`);
  const res = spawnSync(
    'npx',
    ['firebase', 'emulators:export', tmpDir, '--project', PROJECT_ID, '--force'],
    { cwd: WORKDIR, env, encoding: 'utf8' }
  );

  if (res.status !== 0) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw new Error(`firebase emulators:export failed (exit ${res.status}): ${res.stderr || res.stdout}`);
  }

  const snapStats = validateSnapshotDir(tmpDir);
  const meta = {
    exportedAt: new Date().toISOString(),
    exportedAtMs: Date.now(),
    label,
    projectId: PROJECT_ID,
    authUsersCount: snapStats.authUsersCount,
    ...counts,
  };
  fs.writeFileSync(path.join(tmpDir, '.b47-meta.json'), JSON.stringify(meta, null, 2), 'utf8');

  // Verify we are not overwriting a newer snapshot with an older one
  const prevMeta = readMeta(CURRENT_SNAPSHOT_DIR);
  if (prevMeta?.exportedAtMs && meta.exportedAtMs < prevMeta.exportedAtMs) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw new Error('Refusing to overwrite newer persistent snapshot with older timestamp.');
  }

  // Save immutable timestamped backup first
  fs.cpSync(tmpDir, backupDir, { recursive: true });
  validateSnapshotDir(backupDir);

  // Atomically promote to .emulator-data/current
  const prevStaging = path.join(DATA_ROOT, `.prev-current-${ts}`);
  if (fs.existsSync(CURRENT_SNAPSHOT_DIR)) {
    fs.renameSync(CURRENT_SNAPSHOT_DIR, prevStaging);
  }
  fs.renameSync(tmpDir, CURRENT_SNAPSHOT_DIR);
  if (fs.existsSync(prevStaging)) {
    fs.rmSync(prevStaging, { recursive: true, force: true });
  }

  console.log(`[emulator-dev] Export verified -> backup: ${backupDir}`);
  console.log(`[emulator-dev] Persistent snapshot updated: ${CURRENT_SNAPSHOT_DIR}`);
  return { backupDir, meta };
}

function ensurePersistentSnapshotInitialized() {
  fs.mkdirSync(DATA_ROOT, { recursive: true });
  if (fs.existsSync(CURRENT_SNAPSHOT_DIR)) {
    validateSnapshotDir(CURRENT_SNAPSHOT_DIR);
    return true;
  }
  if (!SEED_SNAPSHOT) {
    console.warn(
      `[emulator-dev] WARNING: No persistent snapshot found at ${CURRENT_SNAPSHOT_DIR} and B47_SEED_SNAPSHOT is unset. Starting with an empty emulator; data will persist to ${CURRENT_SNAPSHOT_DIR} on export/exit.`
    );
    return false;
  }
  if (!fs.existsSync(SEED_SNAPSHOT)) {
    throw new Error(`B47_SEED_SNAPSHOT path not found: ${SEED_SNAPSHOT}`);
  }
  validateSnapshotDir(SEED_SNAPSHOT);
  console.log(`[emulator-dev] Initializing ${CURRENT_SNAPSHOT_DIR} from B47_SEED_SNAPSHOT (${SEED_SNAPSHOT})...`);
  fs.cpSync(SEED_SNAPSHOT, CURRENT_SNAPSHOT_DIR, { recursive: true });
  const stats = validateSnapshotDir(CURRENT_SNAPSHOT_DIR);
  fs.writeFileSync(
    path.join(CURRENT_SNAPSHOT_DIR, '.b47-meta.json'),
    JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        exportedAtMs: Date.now(),
        label: 'seeded-from-env-snapshot',
        projectId: PROJECT_ID,
        authUsersCount: stats.authUsersCount,
      },
      null,
      2
    ),
    'utf8'
  );
  return true;
}

async function startEmulator() {
  const existingLock = readLock();
  const status = await isEmulatorRunning();

  if (status.running) {
    console.log(
      `[emulator-dev] Emulator already running (Firestore:${FIRESTORE_PORT}, Auth:${AUTH_PORT}, Storage:${STORAGE_PORT}` +
        `${existingLock?.pid ? `, PID:${existingLock.pid}` : ''}). Not restarting.`
    );
    return;
  }
  if (status.anyPortOpen || (existingLock?.pid && isPidAlive(existingLock.pid))) {
    throw new Error(
      `Partial emulator or active lock detected (auth:${status.authUp}, firestore:${status.fsUp}, storage:${status.stUp}, pid:${existingLock?.pid}). Refusing duplicate startup.`
    );
  }

  const hasInitialSnapshot = ensurePersistentSnapshotInitialized();
  if (hasInitialSnapshot) {
    validateSnapshotDir(CURRENT_SNAPSHOT_DIR);
  }

  const emulatorArgs = [
    'firebase',
    'emulators:start',
    '--config',
    FIREBASE_DEV_CONFIG,
    '--project',
    PROJECT_ID,
    '--only',
    'auth,firestore,storage',
    ...(hasInitialSnapshot ? ['--import', CURRENT_SNAPSHOT_DIR] : []),
    '--export-on-exit',
    CURRENT_SNAPSHOT_DIR,
  ];

  const outFd = fs.openSync(EMULATOR_LOG, 'a');
  const child = spawn('npx', emulatorArgs, {
      cwd: WORKDIR,
      detached: true,
      stdio: ['ignore', outFd, outFd],
      env: { ...process.env, FIREBASE_PROJECT_ID: PROJECT_ID },
    }
  );
  child.unref();
  fs.closeSync(outFd);

  fs.writeFileSync(
    LOCK_FILE,
    JSON.stringify(
      {
        pid: child.pid,
        startedAt: new Date().toISOString(),
        firestorePort: FIRESTORE_PORT,
        authPort: AUTH_PORT,
        storagePort: STORAGE_PORT,
        hubPort: HUB_PORT,
        dataDir: CURRENT_SNAPSHOT_DIR,
      },
      null,
      2
    ),
    'utf8'
  );

  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const s = await isEmulatorRunning();
    if (s.running) {
      console.log(
        `[emulator-dev] Persistent emulator READY (PID ${child.pid}) -> Firestore:${FIRESTORE_PORT}, Auth:${AUTH_PORT}, Storage:${STORAGE_PORT}`
      );
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Timed out waiting for Firebase Emulator ports. Check ${EMULATOR_LOG}`);
}

function findListeningPids(ports) {
  const pids = new Set();
  for (const port of ports) {
    const res = spawnSync('lsof', ['-ti', `tcp:${port}`], { encoding: 'utf8' });
    if (res.status === 0 && res.stdout) {
      for (const line of res.stdout.trim().split(/\s+/)) {
        const n = Number(line);
        if (Number.isInteger(n) && n > 0 && n !== process.pid) pids.add(n);
      }
    }
  }
  return Array.from(pids);
}

async function stopEmulator({ skipExport = false } = {}) {
  const status = await isEmulatorRunning();
  if (!status.anyPortOpen) {
    if (fs.existsSync(LOCK_FILE)) fs.unlinkSync(LOCK_FILE);
    console.log('[emulator-dev] Emulator is already stopped.');
    return;
  }

  if (!skipExport && status.running) {
    await exportLiveEmulator('pre-stop');
  }

  const lock = readLock();
  const targetPids = new Set(findListeningPids([FIRESTORE_PORT, AUTH_PORT, STORAGE_PORT, HUB_PORT]));
  if (lock?.pid && isPidAlive(lock.pid)) {
    targetPids.add(lock.pid);
  }

  for (const pid of targetPids) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {}
  }

  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    const s = await isEmulatorRunning();
    if (!s.anyPortOpen) {
      if (fs.existsSync(LOCK_FILE)) fs.unlinkSync(LOCK_FILE);
      console.log('[emulator-dev] Emulator stopped cleanly.');
      return;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error('Emulator did not stop cleanly within timeout.');
}

async function safeRestartEmulator() {
  const status = await isEmulatorRunning();
  if (!status.running) {
    throw new Error('Safe restart aborted: emulator is not currently running.');
  }

  const { meta: preMeta } = await exportLiveEmulator('pre-restart');
  await stopEmulator({ skipExport: true });
  await startEmulator();

  const postCounts = await collectLiveVerificationCounts();
  if (postCounts.companiesCount !== preMeta.companiesCount) {
    throw new Error(
      `Post-restart verification failed: companies count ${postCounts.companiesCount} !== ${preMeta.companiesCount}`
    );
  }
  for (const cid of preMeta.companyIds) {
    const pre = preMeta.perCompany[cid];
    const post = postCounts.perCompany[cid];
    if (
      !post ||
      post.employees !== pre.employees ||
      post.attendance !== pre.attendance ||
      post.leave_requests !== pre.leave_requests ||
      post.claims !== pre.claims
    ) {
      throw new Error(`Post-restart verification mismatch for ${cid}: pre=${JSON.stringify(pre)} post=${JSON.stringify(post)}`);
    }
  }
  console.log('[emulator-dev] Safe restart verified: all tenant collections & counts restored identically.');
}

async function startPreviewOnly() {
  const emu = await isEmulatorRunning();
  if (!emu.running) {
    throw new Error('Cannot start preview: persistent emulator is not running. Run: npm run emulator:start');
  }
  const previewPortOpen = await checkTcpPort(4200);
  if (previewPortOpen) {
    console.log('[emulator-dev] Preview server already listening on http://localhost:4200');
    return;
  }
  fs.mkdirSync(DATA_ROOT, { recursive: true });
  const outFd = fs.openSync(PREVIEW_LOG, 'a');
  const child = spawn('node', [path.join(WORKDIR, 'scripts', 'preview-server.mjs')], {
    cwd: WORKDIR,
    detached: true,
    stdio: ['ignore', outFd, outFd],
    env: process.env,
  });
  child.unref();
  fs.closeSync(outFd);

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (await checkTcpPort(4200)) {
      console.log(`[emulator-dev] Preview server READY at http://localhost:4200 (PID ${child.pid})`);
      return;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Timed out waiting for preview server on port 4200. Check ${PREVIEW_LOG}`);
}

async function stopPreviewOnly() {
  const pids = new Set(findListeningPids([4200]));
  if (fs.existsSync(PREVIEW_PID_FILE)) {
    const pid = Number(fs.readFileSync(PREVIEW_PID_FILE, 'utf8').trim());
    if (isPidAlive(pid)) pids.add(pid);
  }
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {}
  }
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (!(await checkTcpPort(4200))) {
      if (fs.existsSync(PREVIEW_PID_FILE)) fs.unlinkSync(PREVIEW_PID_FILE);
      console.log('[emulator-dev] Preview server stopped (Firebase Emulator untouched).');
      return;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Preview server did not stop within timeout.');
}

async function printStatus() {
  const emu = await isEmulatorRunning();
  const previewUp = await checkTcpPort(4200);
  const lock = readLock();
  const meta = readMeta(CURRENT_SNAPSHOT_DIR);
  console.log(
    JSON.stringify(
      {
        emulator: { ...emu, lock },
        preview: { running: previewUp, url: 'http://localhost:4200' },
        persistentSnapshot: {
          path: CURRENT_SNAPSHOT_DIR,
          exists: fs.existsSync(CURRENT_SNAPSHOT_DIR),
          meta,
        },
      },
      null,
      2
    )
  );
}

const cmd = process.argv[2] || 'status';
const arg = process.argv[3];

(async () => {
  switch (cmd) {
    case 'status':
      await printStatus();
      break;
    case 'start':
      await startEmulator();
      break;
    case 'stop':
      await stopEmulator();
      break;
    case 'export':
      await exportLiveEmulator(arg || 'manual');
      break;
    case 'safe-restart':
      await safeRestartEmulator();
      break;
    case 'preview:start':
      await startPreviewOnly();
      break;
    case 'preview:stop':
      await stopPreviewOnly();
      break;
    case 'preview:restart':
      await stopPreviewOnly();
      await startPreviewOnly();
      break;
    default:
      console.error(`Unknown command: ${cmd}`);
      process.exit(1);
  }
})().catch((err) => {
  console.error('[emulator-dev] ERROR:', err.message || err);
  process.exit(1);
});
