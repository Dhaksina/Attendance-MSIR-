# AtomSI — Local Development & Emulator Persistence Runbook (B4.7)

## Architecture Overview

Local development separates the **Firebase Emulator** lifecycle from the **Vite Frontend Preview** lifecycle so rebuilding or restarting `http://localhost:4200` never restarts or wipes the Firebase Emulator.

- **Persistent Dev Emulator Ports:** Firestore `127.0.0.1:28080`, Auth `127.0.0.1:29099`, Storage `127.0.0.1:29199`, Hub `127.0.0.1:4400` (`firebase.dev.json`).
- **Frontend Preview Server:** `http://localhost:4200` (`scripts/preview-server.mjs`), connects to the running emulator ports without spawning or killing the emulator.
- **Persistent Snapshot Directory:** `.emulator-data/current` (gitignored).
- **Timestamped Backups:** `.emulator-backups/b47-<label>-<timestamp>` (gitignored).
- **Immutable Legacy Backups (Never Modified):**
  - `firebase-export-1797247756370kJ0WNo/`
  - `firebase-export-1797247765740vg9Nu0/`
  - `firebase-export-1797251257157OVqJxQ/`
  - `emulator_live_snapshot_b1_branding` (read-only initial seed)

---

## Daily Startup & Restart Commands

### 1. Start Persistent Emulator (Idempotent)
```bash
npm run emulator:start
```
- Checks if ports `28080`, `29099`, `29199` or `.emulator-data/.emulator.lock` are already active. If already running, exits without restarting.
- Imports `.emulator-data/current` (only seeds from `emulator_live_snapshot_b1_branding` if `.emulator-data/current` does not exist yet).

### 2. Start Frontend Preview (`localhost:4200`)
```bash
npm run preview:start
```
- Verifies the Firebase Emulator is running, builds `.preview-dist`, and starts `http://localhost:4200`.

### 3. Frontend-Only Rebuild & Restart (Preserves Emulator State)
```bash
npm run preview:restart
```
- Stops only the preview server (`4200`), rebuilds the frontend bundle + reloads API handlers, and restarts `http://localhost:4200`.
- **Does NOT stop, restart, or touch the Firebase Emulator.**

### 4. Check Status
```bash
npm run emulator:status
```

### 5. Manual Snapshot Export / Backup
```bash
npm run emulator:export manual
```
- Exports live Auth, Firestore, and Storage state, verifies `firestore_export` & `auth_export` metadata and live collection counts, saves a timestamped backup under `.emulator-backups/`, and updates `.emulator-data/current`.

### 6. Controlled Safe Emulator Restart
```bash
npm run emulator:restart
```
Before stopping the emulator, `safe-restart`:
1. Confirms no active `absence_processing_locks` are running.
2. Exports live emulator state to `.emulator-backups/b47-pre-restart-<timestamp>` and `.emulator-data/current`.
3. Verifies export completion and collection counts (`companies`, `employees`, `attendance`, `leave_requests`, `claims`).
4. **Aborts** if export or verification fails.
5. Stops the emulator, restarts it importing `.emulator-data/current`, and verifies post-restart counts match pre-restart counts.

### 7. Safe Shutdown
```bash
npm run emulator:stop
```
- Runs a verified `pre-stop` export before stopping the emulator.

---

## Recovery Procedure

If `.emulator-data/current` is corrupted or you need to roll back to an earlier verified state:
1. Stop the emulator if running: `npm run emulator:stop` (or stop PID in `.emulator-data/.emulator.lock`).
2. Copy the desired backup directory from `.emulator-backups/b47-<label>-<timestamp>` to `.emulator-data/current`:
   ```bash
   rm -rf .emulator-data/current
   cp -R .emulator-backups/b47-<label>-<timestamp> .emulator-data/current
   ```
3. Start the emulator: `npm run emulator:start`.

---

## Known Limitations
- **Hard `SIGKILL` / Sudden Power Loss:** Firebase Emulator holds live writes in memory until exported (`emulator:export`, `emulator:restart`, or graceful `emulator:stop` / `--export-on-exit`). Run `npm run emulator:export` periodically during long manual QA sessions.
- **Automated Regression Suites:** Integration tests (`tests/*.test.mjs`) run on separate isolated ports (`38080/39099/39199` via `firebase.branding_test.json`) so they never interfere with the persistent dev emulator on `28080/29099/29199`.
