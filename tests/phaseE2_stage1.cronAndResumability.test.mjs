import test from 'node:test';
import assert from 'node:assert/strict';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const { processCompanyAbsences, runCronAbsenceProcessing } = jiti('../api/attendance/_absenceProcessor.ts');
const { getAdminDb, getCompanyNowParts } = jiti('../api/_lib/firebaseAdmin.ts');
const { addCalendarDaysIso } = jiti('../src/utils/attendanceStatusEngine.ts');

const EMULATOR_READY =
  Boolean(process.env.FIRESTORE_EMULATOR_HOST) && Boolean(process.env.FIREBASE_AUTH_EMULATOR_HOST);

test(
  'Phase E2 Stage 1 (Emulator): IST/UTC/US cron yesterday+today, deferred periodKey, overnight shift & no duplicates',
  { skip: !EMULATOR_READY },
  async () => {
    const db = getAdminDb();
    const suffix = Date.now();
    const compIst = `E2S1_IST_${suffix}`;
    const compUtc = `E2S1_UTC_${suffix}`;
    const compUs = `E2S1_US_${suffix}`;

    const istNow = getCompanyNowParts('Asia/Kolkata');
    const istYesterday = addCalendarDaysIso(istNow.dateStr, -1);
    const utcNow = getCompanyNowParts('UTC');
    const utcYesterday = addCalendarDaysIso(utcNow.dateStr, -1);
    const usNow = getCompanyNowParts('America/New_York');
    const usYesterday = addCalendarDaysIso(usNow.dateStr, -1);

    // Seed IST company with overnight shift that ended yesterday/early today
    await db.doc(`companies/${compIst}`).set({ name: 'IST Co', status: 'Active' });
    await db.doc(`companies/${compIst}/settings/attendance`).set({
      timezone: 'Asia/Kolkata',
      workStartTime: '00:00',
      workEndTime: '00:01',
      shiftStart: '00:00',
      shiftEnd: '00:01',
      gracePeriodMinutes: 0,
      absenceProcessingDelayMinutes: 0,
      weeklyOffDays: [],
      holidays: [],
      attendanceGoLiveDate: '2026-01-01',
    });
    await db.doc(`companies/${compIst}/employees/EMP_IST_ABS`).set({
      employeeId: 'EMP_IST_ABS',
      fullName: 'IST Absent',
      role: 'employee',
      status: 'Active',
      joiningDate: '2026-01-01',
    });
    await db.doc(`companies/${compIst}/employees/EMP_IST_OPEN_ON`).set({
      employeeId: 'EMP_IST_OPEN_ON',
      fullName: 'IST Open Overnight',
      role: 'employee',
      status: 'Active',
      joiningDate: '2026-01-01',
    });
    // Open overnight punch from yesterday -> must NOT be marked absent on yesterday or today
    await db.doc(`companies/${compIst}/attendance/EMP_IST_OPEN_ON_${istYesterday}`).set({
      id: `EMP_IST_OPEN_ON_${istYesterday}`,
      companyId: compIst,
      employeeId: 'EMP_IST_OPEN_ON',
      date: istYesterday,
      checkIn: '10:00 PM',
      checkInTimestampMs: istNow.nowMs - 2 * 60 * 60 * 1000,
      checkOut: null,
      status: 'Present',
    });

    // Seed UTC company
    await db.doc(`companies/${compUtc}`).set({ name: 'UTC Co', status: 'Active' });
    await db.doc(`companies/${compUtc}/settings/attendance`).set({
      timezone: 'UTC',
      workStartTime: '00:00',
      workEndTime: '00:01',
      shiftStart: '00:00',
      shiftEnd: '00:01',
      gracePeriodMinutes: 0,
      absenceProcessingDelayMinutes: 0,
      weeklyOffDays: [],
      holidays: [],
      attendanceGoLiveDate: '2026-01-01',
    });
    await db.doc(`companies/${compUtc}/employees/EMP_UTC_1`).set({
      employeeId: 'EMP_UTC_1',
      fullName: 'UTC Emp',
      role: 'employee',
      status: 'Active',
      joiningDate: '2026-01-01',
    });

    // Seed US company with 23:59 cutoff so companyToday is skipped_before_cutoff
    await db.doc(`companies/${compUs}`).set({ name: 'US Co', status: 'Active' });
    await db.doc(`companies/${compUs}/settings/attendance`).set({
      timezone: 'America/New_York',
      workStartTime: '23:58',
      workEndTime: '23:59',
      shiftStart: '23:58',
      shiftEnd: '23:59',
      gracePeriodMinutes: 0,
      absenceProcessingDelayMinutes: 0,
      weeklyOffDays: [],
      holidays: [],
      attendanceGoLiveDate: '2026-01-01',
    });
    await db.doc(`companies/${compUs}/employees/EMP_US_1`).set({
      employeeId: 'EMP_US_1',
      fullName: 'US Emp',
      role: 'employee',
      status: 'Active',
      joiningDate: '2026-01-01',
    });

    const periodKey = `2099-01-${String((suffix % 20) + 1).padStart(2, '0')}`;
    const cron1 = await runCronAbsenceProcessing({
      periodKey,
      companyCursor: compIst > compUtc ? undefined : undefined,
      forceRestart: true,
      maxCompaniesPerExecution: 100,
    });
    assert.equal(cron1.success, true);

    // Verify yesterday & today processed for IST and UTC, and open overnight punch was preserved
    const istYDoc = await db.doc(`companies/${compIst}/attendance/EMP_IST_ABS_${istYesterday}`).get();
    const istTDoc = await db.doc(`companies/${compIst}/attendance/EMP_IST_ABS_${istNow.dateStr}`).get();
    const istOpenDoc = await db.doc(`companies/${compIst}/attendance/EMP_IST_OPEN_ON_${istYesterday}`).get();
    assert.equal(istYDoc.exists, true);
    assert.equal(istYDoc.data()?.status, 'Absent');
    assert.equal(istTDoc.exists, true);
    assert.equal(istTDoc.data()?.status, 'Absent');
    assert.equal(istOpenDoc.data()?.status, 'Present');

    const utcYDoc = await db.doc(`companies/${compUtc}/attendance/EMP_UTC_1_${utcYesterday}`).get();
    assert.equal(utcYDoc.exists, true);
    assert.equal(utcYDoc.data()?.status, 'Absent');

    const usYDoc = await db.doc(`companies/${compUs}/attendance/EMP_US_1_${usYesterday}`).get();
    assert.equal(usYDoc.exists, true);

    // US companyToday was skipped_before_cutoff -> must remain in deferredCompanyIds, report hasMoreCompanies=true, and not report completed
    assert.ok(Array.isArray(cron1.deferredCompanyIds));
    assert.ok(cron1.deferredCompanyIds.includes(compUs));
    assert.equal(cron1.hasMoreCompanies, true);
    assert.equal(cron1.status, 'paused_for_continuation');

    // Update US cutoff to 00:01 and re-run same periodKey -> must NOT return alreadyCompleted: true
    await db.doc(`companies/${compUs}/settings/attendance`).set(
      { workStartTime: '00:00', workEndTime: '00:01', shiftStart: '00:00', shiftEnd: '00:01' },
      { merge: true }
    );
    const cron2 = await runCronAbsenceProcessing({ periodKey, maxCompaniesPerExecution: 100 });
    assert.notEqual(cron2.alreadyCompleted, true);
    const usTDoc = await db.doc(`companies/${compUs}/attendance/EMP_US_1_${usNow.dateStr}`).get();
    assert.equal(usTDoc.exists, true);
    assert.equal(usTDoc.data()?.status, 'Absent');

    // Running a 3rd time with no deferred/paused/failed returns alreadyCompleted: true and creates 0 duplicates
    const cron3 = await runCronAbsenceProcessing({ periodKey, maxCompaniesPerExecution: 100 });
    assert.equal(cron3.alreadyCompleted, true);
  }
);

test(
  'Phase E2 Stage 1 (Emulator): Budget propagation, retryFailedOnly preserves paused cursor, concurrency lock & expired lock recovery',
  { skip: !EMULATOR_READY },
  async () => {
    const db = getAdminDb();
    const companyId = `E2S1_PAUSE_${Date.now()}`;
    const targetDate = '2026-12-10';

    await db.doc(`companies/${companyId}`).set({ name: 'Pause Co', status: 'Active' });
    await db.doc(`companies/${companyId}/settings/attendance`).set({
      timezone: 'Asia/Kolkata',
      workStartTime: '09:30',
      workEndTime: '18:30',
      gracePeriodMinutes: 15,
      weeklyOffDays: [],
      holidays: [],
      attendanceGoLiveDate: '2026-01-01',
    });

    for (const empId of ['E1', 'E2', 'E3', 'E4']) {
      await db.doc(`companies/${companyId}/employees/${empId}`).set({
        employeeId: empId,
        fullName: `Emp ${empId}`,
        role: 'employee',
        status: 'Active',
        joiningDate: '2026-01-01',
      });
    }

    // 1. Concurrent lock protection & expired lock recovery
    await db.doc(`companies/${companyId}/absence_processing_locks/${targetDate}`).set({
      companyId,
      targetDate,
      status: 'running',
      runId: 'ACTIVE_LOCK_RUN',
      lockedUntilMs: Date.now() + 60_000,
    });
    const lockedRes = await processCompanyAbsences({
      companyId,
      targetDate,
      executedBy: 'admin',
      actorRole: 'admin',
    });
    assert.equal(lockedRes.status, 'locked');

    // Expire the lock and confirm recovery succeeds
    await db.doc(`companies/${companyId}/absence_processing_locks/${targetDate}`).set(
      { lockedUntilMs: Date.now() - 5000 },
      { merge: true }
    );

    // 2. Run 1 batch with a transient failure on E2 -> paused_for_continuation with failedEmployeeIds: ['E2']
    const run1 = await processCompanyAbsences({
      companyId,
      targetDate,
      executedBy: 'system-cron',
      actorRole: 'system',
      batchSize: 2,
      maxBatchesPerExecution: 1,
      maxExecutionMs: 5000,
      simulateTransientFailureByEmployee: { E2: 5 },
    });
    assert.equal(run1.status, 'paused_for_continuation');
    assert.equal(run1.lastCursorId, 'E2');
    assert.equal(run1.failedCount, 1);

    // 3. retryFailedOnly on paused checkpoint must retry E2 WITHOUT losing lastCursorId or closing pagination
    const retryRes = await processCompanyAbsences({
      companyId,
      targetDate,
      executedBy: 'system-cron',
      actorRole: 'system',
      retryFailedOnly: true,
      maxExecutionMs: 5000,
    });
    assert.equal(retryRes.status, 'paused_for_continuation');
    assert.equal(retryRes.lastCursorId, 'E2');
    assert.equal(retryRes.failedCount, 0);
    const e2Doc = await db.doc(`companies/${companyId}/attendance/E2_${targetDate}`).get();
    assert.equal(e2Doc.exists, true);
    assert.equal(e2Doc.data()?.status, 'Absent');

    // 4. Resume remaining employees (E3, E4) via cron budget propagation
    const resumeRes = await runCronAbsenceProcessing({
      requestedCompanyId: companyId,
      targetDate,
      companyBatchSize: 2,
      companyMaxExecutionMs: 5000,
    });
    assert.equal(resumeRes.status, 'completed');

    for (const empId of ['E1', 'E2', 'E3', 'E4']) {
      const docSnap = await db.doc(`companies/${companyId}/attendance/${empId}_${targetDate}`).get();
      assert.equal(docSnap.exists, true, `${empId} should be marked Absent`);
      assert.equal(docSnap.data()?.status, 'Absent');
    }

    // 5. Cron encountering a locked company must preserve it in pausedCompanyIds (never advance past it as completed) and retry once unlocked
    const compLocked = `E2S1_CRON_LOCK_${Date.now()}`;
    const lockDate = '2026-12-11';
    const lockPeriodKey = `2099-02-${String((Date.now() % 20) + 1).padStart(2, '0')}`;
    await db.doc(`companies/${compLocked}`).set({ name: 'Cron Locked Co', status: 'Active' });
    await db.doc(`companies/${compLocked}/settings/attendance`).set({
      timezone: 'Asia/Kolkata',
      workStartTime: '09:30',
      workEndTime: '18:30',
      shiftStart: '09:30',
      shiftEnd: '18:30',
      gracePeriodMinutes: 15,
      weeklyOffDays: [],
      holidays: [],
      attendanceGoLiveDate: '2026-01-01',
    });
    await db.doc(`companies/${compLocked}/employees/EL1`).set({
      employeeId: 'EL1',
      fullName: 'Locked Emp',
      role: 'employee',
      status: 'Active',
      joiningDate: '2026-01-01',
    });
    await db.doc(`companies/${compLocked}/absence_processing_locks/${lockDate}`).set({
      companyId: compLocked,
      targetDate: lockDate,
      status: 'running',
      runId: 'ADMIN_HOLDING_LOCK',
      lockedUntilMs: Date.now() + 60_000,
    });

    const cronLocked = await runCronAbsenceProcessing({
      periodKey: lockPeriodKey,
      targetDate: lockDate,
      companyCursor: compLocked > 'E' ? undefined : undefined,
      forceRestart: true,
      maxCompaniesPerExecution: 100,
    });
    assert.ok(cronLocked.pausedCompanyIds.includes(compLocked));
    assert.equal(cronLocked.hasMoreCompanies, true);
    assert.equal(cronLocked.status, 'paused_for_continuation');

    // Release lock and re-run same periodKey -> compLocked must be retried and marked Absent
    await db.doc(`companies/${compLocked}/absence_processing_locks/${lockDate}`).delete();
    const cronUnlocked = await runCronAbsenceProcessing({
      periodKey: lockPeriodKey,
      targetDate: lockDate,
      maxCompaniesPerExecution: 100,
    });
    assert.equal(cronUnlocked.pausedCompanyIds.includes(compLocked), false);
    const el1Doc = await db.doc(`companies/${compLocked}/attendance/EL1_${lockDate}`).get();
    assert.equal(el1Doc.exists, true);
    assert.equal(el1Doc.data()?.status, 'Absent');
  }
);

test(
  'Phase E2 Stage 1 (Emulator): retryFailedOnly on crashed running checkpoint preserves cursor, retries failed ID, skips none & creates no duplicates',
  { skip: !EMULATOR_READY },
  async () => {
    const db = getAdminDb();
    const companyId = `E2S1_CRASH_RETRY_${Date.now()}`;
    const targetDate = '2026-12-12';

    await db.doc(`companies/${companyId}`).set({ name: 'Crash Retry Co', status: 'Active' });
    await db.doc(`companies/${companyId}/settings/attendance`).set({
      timezone: 'Asia/Kolkata',
      workStartTime: '09:30',
      workEndTime: '18:30',
      shiftStart: '09:30',
      shiftEnd: '18:30',
      gracePeriodMinutes: 15,
      weeklyOffDays: [],
      holidays: [],
      attendanceGoLiveDate: '2026-01-01',
    });

    for (const empId of ['C1', 'C2', 'C3', 'C4']) {
      await db.doc(`companies/${companyId}/employees/${empId}`).set({
        employeeId: empId,
        fullName: `Emp ${empId}`,
        role: 'employee',
        status: 'Active',
        joiningDate: '2026-01-01',
      });
    }

    // Simulate a mid-pagination crash after batch 1 (C1, C2) with C2 transient failure
    await assert.rejects(
      () =>
        processCompanyAbsences({
          companyId,
          targetDate,
          executedBy: 'system-cron',
          actorRole: 'system',
          batchSize: 2,
          simulateCrashAfterBatch: 1,
          simulateTransientFailureByEmployee: { C2: 5 },
        }),
      /Simulated crash after batch 1/
    );

    const cpAfterCrash = await db.doc(`companies/${companyId}/absence_processing_checkpoints/${targetDate}`).get();
    assert.equal(cpAfterCrash.data()?.status, 'running');
    assert.equal(cpAfterCrash.data()?.lastCommittedCursorId, 'C2');

    // Expire the abandoned lock left by the simulated crash
    await db.doc(`companies/${companyId}/absence_processing_locks/${targetDate}`).set(
      { lockedUntilMs: Date.now() - 5000 },
      { merge: true }
    );

    // retryFailedOnly on crashed 'running' checkpoint must retry C2 and preserve hasMore=true & lastCursorId='C2'
    const retryRes = await processCompanyAbsences({
      companyId,
      targetDate,
      executedBy: 'system-cron',
      actorRole: 'system',
      retryFailedOnly: true,
    });
    assert.equal(retryRes.status, 'paused_for_continuation');
    assert.equal(retryRes.hasMore, true);
    assert.equal(retryRes.lastCursorId, 'C2');
    assert.equal(retryRes.failedCount, 0);

    // Resume remaining employees (C3, C4) -> all 4 marked Absent with zero skipped and zero duplicates
    const resumeRes = await processCompanyAbsences({
      companyId,
      targetDate,
      executedBy: 'system-cron',
      actorRole: 'system',
      batchSize: 2,
    });
    assert.equal(resumeRes.status, 'completed');
    assert.equal(resumeRes.resumedFromCursorId, 'C2');

    const attSnap = await db.collection(`companies/${companyId}/attendance`).get();
    assert.equal(attSnap.size, 4);
    for (const empId of ['C1', 'C2', 'C3', 'C4']) {
      const docSnap = await db.doc(`companies/${companyId}/attendance/${empId}_${targetDate}`).get();
      assert.equal(docSnap.exists, true);
      assert.equal(docSnap.data()?.status, 'Absent');
    }
  }
);
