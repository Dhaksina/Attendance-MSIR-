import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const jiti = require('jiti')(import.meta.url);

const hasEmulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST);

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    send(payload) {
      this.body = typeof payload === 'string' ? JSON.parse(payload) : payload;
      return this;
    },
    end() {
      return this;
    },
    setHeader() {
      return this;
    },
  };
  return res;
}

test(
  'Phase S2.5 Emulator Suite: Bounded batching (250 employees), checkpoint continuation, locks, idempotency, eligibility, retry & security',
  { skip: !hasEmulator && 'Firebase Emulators not active' },
  async () => {
    const adminMod = jiti('../api/_lib/firebaseAdmin.ts');
    const processorMod = jiti('../api/attendance/_absenceProcessor.ts');
    const {
      processCompanyAbsences,
      handleAbsenceProcessing,
      renewCompanyLock,
      releaseCompanyLock,
      saveCheckpointTx,
    } = processorMod;

    const db = adminMod.getAdminDb();
    const adminAuth = adminMod.getAdminAuth();

    const suffix = Date.now();
    const companyScale = `S25_SCALE_${suffix}`;
    const companyA = `S25_A_${suffix}`;
    const companyB = `S25_B_${suffix}`;
    const targetDate = '2026-12-10'; // Thursday

    // Seed company settings (effective-dated + goLiveDate 2026-12-01, timezone Asia/Kolkata)
    const baseSettings = {
      shiftStart: '09:00',
      shiftEnd: '17:30',
      gracePeriodMinutes: 10,
      absenceProcessingDelayMinutes: 30,
      attendanceGoLiveDate: '2026-12-01',
      attendanceCycleStartDay: 26,
      timezone: 'Asia/Kolkata',
      weeklyOffDays: [0],
      holidays: [{ date: '2026-12-09', name: 'Holiday', type: 'Company' }],
      policyVersions: [
        {
          versionId: 'v1',
          effectiveFrom: '2026-12-01',
          shiftStart: '09:00',
          shiftEnd: '17:30',
          gracePeriodMinutes: 10,
          absenceProcessingDelayMinutes: 30,
          attendanceGoLiveDate: '2026-12-01',
          attendanceCycleStartDay: 26,
          timezone: 'Asia/Kolkata',
          weeklyOffDays: [0],
          holidays: [{ date: '2026-12-09', name: 'Holiday', type: 'Company' }],
        },
      ],
    };
    await Promise.all([
      db.doc(`companies/${companyScale}/settings/attendance`).set({ companyId: companyScale, ...baseSettings }),
      db.doc(`companies/${companyA}/settings/attendance`).set({ companyId: companyA, ...baseSettings }),
      db.doc(`companies/${companyB}/settings/attendance`).set({ companyId: companyB, ...baseSettings }),
    ]);

    // A. Scale & Continuation: Seed 250 employees in companyScale
    const scaleBatch = db.batch();
    for (let i = 1; i <= 250; i++) {
      const empId = `S_EMP_${String(i).padStart(3, '0')}`;
      scaleBatch.set(db.doc(`companies/${companyScale}/employees/${empId}`), {
        companyId: companyScale,
        employeeId: empId,
        fullName: `Scale Employee ${i}`,
        role: 'employee',
        status: 'Active',
        joiningDate: '2026-01-01',
      });
    }
    await scaleBatch.commit();

    // Run 1: maxBatchesPerExecution = 1 with batchSize = 100 -> pauses with hasMore = true
    const t0 = performance.now();
    const run1 = await processCompanyAbsences({
      companyId: companyScale,
      targetDate,
      executedBy: 'system',
      actorRole: 'system',
      batchSize: 100,
      concurrencyLimit: 10,
      maxBatchesPerExecution: 1,
    });
    assert.equal(run1.status, 'paused_for_continuation');
    assert.equal(run1.hasMore, true);
    assert.equal(run1.batchesProcessed, 1);
    assert.equal(run1.totalEvaluated, 100);
    assert.equal(run1.markedAbsentCount, 100);
    assert.equal(run1.lastCursorId, 'S_EMP_100');

    // Run 2: resumes from S_EMP_100 and completes remaining 150 employees across 2 batches (100 + 50)
    const run2 = await processCompanyAbsences({
      companyId: companyScale,
      targetDate,
      executedBy: 'system',
      actorRole: 'system',
      batchSize: 100,
      concurrencyLimit: 10,
    });
    const scaleDurationMs = Math.round(performance.now() - t0);
    assert.equal(run2.status, 'completed');
    assert.equal(run2.hasMore, false);
    assert.equal(run2.resumedFromCursorId, 'S_EMP_100');
    assert.equal(run2.batchesProcessed, 2);
    assert.equal(run2.totalEvaluated, 150);
    assert.equal(run2.markedAbsentCount, 150);
    console.log(
      `[S2.5 Scale 250 employees] batchSize=100, 3 total batches (1 paused + 2 resumed) in ${scaleDurationMs}ms`
    );

    // D. Idempotency: re-running companyScale marks 0 new absences and skips all 250
    const idemRun = await processCompanyAbsences({
      companyId: companyScale,
      targetDate,
      executedBy: 'system',
      actorRole: 'system',
      batchSize: 100,
    });
    assert.equal(idemRun.status, 'completed');
    assert.equal(idemRun.markedAbsentCount, 0);
    assert.equal(idemRun.alreadyRecordedCount, 250);

    // E. Eligibility & Business Rules in companyA:
    // - E_ACTIVE: eligible -> Marked Absent
    // - E_RESIGNED_ELIGIBLE: status='Inactive', relievingDate='2026-12-15' -> HAS obligation on 2026-12-10 -> Marked Absent!
    // - E_RESIGNED_PAST: status='Inactive', relievingDate='2026-12-05' -> Excluded
    // - E_FUTURE_JOIN: joiningDate='2026-12-12' -> Excluded
    // - E_ADMIN: role='admin' -> Excluded
    // - E_PRESENT: existing Present attendance -> Preserved
    // - E_TRANS: transient error -> Retries and succeeds
    // - E_PERM: permanent error -> Fails batch item, marks partial_failure, then retryFailedOnly recovers
    await Promise.all([
      db.doc(`companies/${companyA}/employees/E_ACTIVE`).set({
        companyId: companyA,
        employeeId: 'E_ACTIVE',
        fullName: 'Active Emp',
        role: 'employee',
        status: 'Active',
        joiningDate: '2026-01-01',
      }),
      db.doc(`companies/${companyA}/employees/E_RESIGNED_ELIGIBLE`).set({
        companyId: companyA,
        employeeId: 'E_RESIGNED_ELIGIBLE',
        fullName: 'Resigned Historical Obligation',
        role: 'employee',
        status: 'Inactive',
        joiningDate: '2026-01-01',
        relievingDate: '2026-12-15',
      }),
      db.doc(`companies/${companyA}/employees/E_RESIGNED_PAST`).set({
        companyId: companyA,
        employeeId: 'E_RESIGNED_PAST',
        fullName: 'Resigned Past',
        role: 'employee',
        status: 'Inactive',
        joiningDate: '2026-01-01',
        relievingDate: '2026-12-05',
      }),
      db.doc(`companies/${companyA}/employees/E_FUTURE_JOIN`).set({
        companyId: companyA,
        employeeId: 'E_FUTURE_JOIN',
        fullName: 'Future Joiner',
        role: 'employee',
        status: 'Active',
        joiningDate: '2026-12-12',
      }),
      db.doc(`companies/${companyA}/employees/E_ADMIN`).set({
        companyId: companyA,
        employeeId: 'E_ADMIN',
        fullName: 'Admin',
        role: 'admin',
        status: 'Active',
      }),
      db.doc(`companies/${companyA}/employees/E_PRESENT`).set({
        companyId: companyA,
        employeeId: 'E_PRESENT',
        fullName: 'Present Emp',
        role: 'employee',
        status: 'Active',
        joiningDate: '2026-01-01',
      }),
      db.doc(`companies/${companyA}/attendance/E_PRESENT_${targetDate}`).set({
        id: `E_PRESENT_${targetDate}`,
        companyId: companyA,
        employeeId: 'E_PRESENT',
        date: targetDate,
        status: 'Present',
      }),
      db.doc(`companies/${companyA}/employees/E_TRANS`).set({
        companyId: companyA,
        employeeId: 'E_TRANS',
        fullName: 'Transient Retry Emp',
        role: 'employee',
        status: 'Active',
        joiningDate: '2026-01-01',
      }),
      db.doc(`companies/${companyA}/employees/E_PERM`).set({
        companyId: companyA,
        employeeId: 'E_PERM',
        fullName: 'Permanent Fail Emp',
        role: 'employee',
        status: 'Active',
        joiningDate: '2026-01-01',
      }),
      db.doc(`companies/${companyB}/employees/B_EMP`).set({
        companyId: companyB,
        employeeId: 'B_EMP',
        fullName: 'Company B Emp',
        role: 'employee',
        status: 'Active',
        joiningDate: '2026-01-01',
      }),
    ]);

    const partialRes = await processCompanyAbsences({
      companyId: companyA,
      targetDate,
      executedBy: 'system',
      actorRole: 'system',
      batchSize: 20,
      retryBaseDelayMs: 5,
      simulateTransientFailureByEmployee: { E_TRANS: 1 },
      simulateFailureForEmployeeId: 'E_PERM',
    });

    assert.equal(partialRes.status, 'partial_failure');
    assert.equal(partialRes.failedCount, 1);
    assert.equal(partialRes.failures[0].employeeId, 'E_PERM');
    assert.equal(partialRes.retryCount, 1); // E_TRANS retried & succeeded!
    assert.deepEqual(
      partialRes.markedEmployeeIds.sort(),
      ['E_ACTIVE', 'E_RESIGNED_ELIGIBLE', 'E_TRANS']
    );
    assert.equal(
      (await db.doc(`companies/${companyA}/attendance/E_PRESENT_${targetDate}`).get()).data().status,
      'Present'
    );
    assert.equal(
      (await db.doc(`companies/${companyA}/attendance/E_RESIGNED_PAST_${targetDate}`).get()).exists,
      false
    );
    assert.equal(
      (await db.doc(`companies/${companyA}/attendance/E_FUTURE_JOIN_${targetDate}`).get()).exists,
      false
    );

    // Controlled retryFailedOnly recovers E_PERM without duplicating others
    const retryRes = await processCompanyAbsences({
      companyId: companyA,
      targetDate,
      executedBy: 'system',
      actorRole: 'system',
      retryFailedOnly: true,
    });
    assert.equal(retryRes.status, 'completed');
    assert.deepEqual(retryRes.markedEmployeeIds, ['E_PERM']);

    // C. Concurrency, Lock Ownership, Lease Renewal, Expired Lock Recovery & Stale Checkpoint Rejection
    const lockRefB = db.doc(`companies/${companyB}/absence_processing_locks/${targetDate}`);
    const cpRefB = db.doc(`companies/${companyB}/absence_processing_checkpoints/${targetDate}`);

    // Crash after batch 1 holding lock
    await assert.rejects(() =>
      processCompanyAbsences({
        companyId: companyB,
        targetDate,
        executedBy: 'crasher',
        actorRole: 'system',
        batchSize: 1,
        simulateCrashAfterBatch: 1,
      })
    );
    // While lock is active, concurrent execution returns status='locked'
    const lockedAttempt = await processCompanyAbsences({
      companyId: companyB,
      targetDate,
      executedBy: 'concurrent',
      actorRole: 'system',
    });
    assert.equal(lockedAttempt.status, 'locked');

    // Stale execution cannot renew, release, or overwrite newer checkpoint
    assert.equal(await renewCompanyLock(db, lockRefB, 'STALE_RUN_ID'), false);
    assert.equal(await releaseCompanyLock(db, lockRefB, 'STALE_RUN_ID', 'completed'), false);
    await assert.rejects(
      () =>
        saveCheckpointTx(
          db,
          cpRefB,
          'STALE_RUN_ID',
          {
            companyId: companyB,
            targetDate,
            status: 'completed',
          },
          lockRefB
        ),
      (err) => err?.statusCode === 409
    );

    // Expire lock -> recovery succeeds!
    await lockRefB.set({ lockedUntilMs: Date.now() - 5000 }, { merge: true });
    const recoveredRun = await processCompanyAbsences({
      companyId: companyB,
      targetDate,
      executedBy: 'recovery',
      actorRole: 'system',
    });
    assert.equal(recoveredRun.status, 'completed');

    // F. Unauthorized & cross-company HTTP API protection
    const admUid = `${companyA}_ADM`;
    await adminAuth.createUser({ uid: admUid });
    const customTok = await adminAuth.createCustomToken(admUid, {
      companyId: companyA,
      employeeId: 'E_ADMIN',
      role: 'admin',
      authVersion: 1,
    });
    await db.doc(`companies/${companyA}/employees/E_ADMIN`).set({ authUid: admUid, authVersion: 1 }, { merge: true });
    const authRes = await fetch(
      `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=demo`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: customTok, returnSecureToken: true }),
      }
    );
    const { idToken } = await authRes.json();

    const unauthRes = makeRes();
    await handleAbsenceProcessing(
      { method: 'POST', headers: {}, body: { action: 'retry_failed', targetDate }, query: {} },
      unauthRes
    );
    assert.equal(unauthRes.statusCode, 401);

    const crossRes = makeRes();
    await handleAbsenceProcessing(
      {
        method: 'POST',
        headers: { authorization: `Bearer ${idToken}` },
        body: { action: 'retry_failed', companyId: companyB, targetDate },
        query: {},
      },
      crossRes
    );
    assert.equal(crossRes.statusCode, 403);
  }
);

test(
  'Phase S2.5 Audit Remediation Suite: Multi-company CRON_SECRET continuation (>50), crash recovery, overlapping cron lock, paginated exclusions/archives & failure merge across pause/resume',
  { skip: !hasEmulator && 'Firebase Emulators not active' },
  async () => {
    const adminMod = jiti('../api/_lib/firebaseAdmin.ts');
    const processorMod = jiti('../api/attendance/_absenceProcessor.ts');
    const { processCompanyAbsences, runCronAbsenceProcessing, handleAbsenceProcessing } = processorMod;
    const db = adminMod.getAdminDb();

    const prevCronSecret = process.env.CRON_SECRET;
    process.env.CRON_SECRET = 's25-audit-cron-secret';

    try {
      const suffix = Date.now();
      const targetDate = '2026-12-10';
      const periodKey = '2026-12-10';
      const baseSettings = {
        shiftStart: '09:00',
        shiftEnd: '17:30',
        gracePeriodMinutes: 10,
        absenceProcessingDelayMinutes: 30,
        attendanceGoLiveDate: '2026-12-01',
        attendanceCycleStartDay: 26,
        timezone: 'Asia/Kolkata',
        weeklyOffDays: [0],
        holidays: [],
      };

      // 1. Paginated exclusion queries (>500 leaves, >500 regularizations) + >50 archived policy docs
      const pagCo = `S25_PAG_${suffix}`;
      await db.doc(`companies/${pagCo}/settings/attendance`).set({
        companyId: pagCo,
        ...baseSettings,
        hasArchivedPolicyVersions: true,
        policyVersions: [],
      });

      // Seed 55 archived policy docs (paginated in pages of 50); 55th has effectiveFrom 2026-12-01 with custom weeklyOffDays
      for (let batchStart = 1; batchStart <= 55; batchStart += 25) {
        const b = db.batch();
        for (let i = batchStart; i < Math.min(batchStart + 25, 56); i++) {
          const docId = `attendance_policy_archive_${String(i).padStart(3, '0')}`;
          b.set(db.doc(`companies/${pagCo}/settings/${docId}`), {
            versions: [
              {
                versionId: `v_${i}`,
                effectiveFrom: i === 55 ? '2026-12-01' : '2025-01-01',
                shiftStart: '09:00',
                shiftEnd: '17:30',
                gracePeriodMinutes: 10,
                absenceProcessingDelayMinutes: 30,
                attendanceGoLiveDate: '2026-12-01',
                attendanceCycleStartDay: 26,
                timezone: 'Asia/Kolkata',
                weeklyOffDays: [0],
                holidays: i === 55 ? [{ date: '2026-12-11', name: 'ArchivePage2Holiday', type: 'Company' }] : [],
              },
            ],
          });
        }
        await b.commit();
      }

      // Seed 520 approved leaves & 510 approved regularizations (both > EXCLUSION_QUERY_PAGE_SIZE=500)
      for (let start = 1; start <= 520; start += 250) {
        const lb = db.batch();
        for (let i = start; i < Math.min(start + 250, 521); i++) {
          const id = `L_${String(i).padStart(4, '0')}`;
          lb.set(db.doc(`companies/${pagCo}/leave_requests/${id}`), {
            companyId: pagCo,
            employeeId: i === 520 ? 'PAG_EMP_LEAVE' : `OTHER_L_${i}`,
            status: 'Approved',
            category: 'Casual',
            fromDate: targetDate,
            toDate: targetDate,
          });
        }
        await lb.commit();
      }
      for (let start = 1; start <= 510; start += 250) {
        const rb = db.batch();
        for (let i = start; i < Math.min(start + 250, 511); i++) {
          const id = `R_${String(i).padStart(4, '0')}`;
          rb.set(db.doc(`companies/${pagCo}/regularization_requests/${id}`), {
            companyId: pagCo,
            employeeId: i === 510 ? 'PAG_EMP_REG' : `OTHER_R_${i}`,
            status: 'Approved',
            date: targetDate,
          });
        }
        await rb.commit();
      }

      await Promise.all([
        db.doc(`companies/${pagCo}/employees/PAG_EMP_LEAVE`).set({
          companyId: pagCo,
          employeeId: 'PAG_EMP_LEAVE',
          fullName: 'Leave Page 2',
          role: 'employee',
          status: 'Active',
          joiningDate: '2026-01-01',
        }),
        db.doc(`companies/${pagCo}/employees/PAG_EMP_REG`).set({
          companyId: pagCo,
          employeeId: 'PAG_EMP_REG',
          fullName: 'Reg Page 2',
          role: 'employee',
          status: 'Active',
          joiningDate: '2026-01-01',
        }),
        db.doc(`companies/${pagCo}/employees/PAG_EMP_ABSENT`).set({
          companyId: pagCo,
          employeeId: 'PAG_EMP_ABSENT',
          fullName: 'Absent Emp',
          role: 'employee',
          status: 'Active',
          joiningDate: '2026-01-01',
        }),
      ]);

      const pagRes = await processCompanyAbsences({
        companyId: pagCo,
        targetDate,
        executedBy: 'system',
        actorRole: 'system',
      });
      assert.equal(pagRes.status, 'completed');
      assert.deepEqual(pagRes.markedEmployeeIds, ['PAG_EMP_ABSENT']);
      assert.equal(pagRes.excludedCount, 2);

      // Verify archive page 2 holiday (2026-12-11) is applied
      const archiveHolRes = await processCompanyAbsences({
        companyId: pagCo,
        targetDate: '2026-12-11',
        executedBy: 'system',
        actorRole: 'system',
      });
      assert.equal(archiveHolRes.status, 'completed');
      assert.equal(archiveHolRes.markedAbsentCount, 0);
      assert.equal(archiveHolRes.excludedCount, 3);

      // 2. Previous failed IDs retained across pause/resume & cleared on successful retry
      const failMergeCo = `S25_FM_${suffix}`;
      await db.doc(`companies/${failMergeCo}/settings/attendance`).set({ companyId: failMergeCo, ...baseSettings });
      await Promise.all([
        db.doc(`companies/${failMergeCo}/employees/FM_1`).set({
          companyId: failMergeCo,
          employeeId: 'FM_1',
          fullName: 'FM 1',
          role: 'employee',
          status: 'Active',
          joiningDate: '2026-01-01',
        }),
        db.doc(`companies/${failMergeCo}/employees/FM_2`).set({
          companyId: failMergeCo,
          employeeId: 'FM_2',
          fullName: 'FM 2',
          role: 'employee',
          status: 'Active',
          joiningDate: '2026-01-01',
        }),
      ]);

      const fmBatch1 = await processCompanyAbsences({
        companyId: failMergeCo,
        targetDate,
        executedBy: 'system',
        actorRole: 'system',
        batchSize: 1,
        maxBatchesPerExecution: 1,
        simulateFailureForEmployeeId: 'FM_1',
      });
      assert.equal(fmBatch1.status, 'paused_for_continuation');
      assert.equal(fmBatch1.failedCount, 1);

      const fmBatch2 = await processCompanyAbsences({
        companyId: failMergeCo,
        targetDate,
        executedBy: 'system',
        actorRole: 'system',
        batchSize: 1,
      });
      assert.equal(fmBatch2.status, 'partial_failure');
      assert.equal(fmBatch2.failedCount, 1);
      assert.equal(fmBatch2.failures[0].employeeId, 'FM_1');
      assert.deepEqual(fmBatch2.markedEmployeeIds, ['FM_2']);

      const fmRetry = await processCompanyAbsences({
        companyId: failMergeCo,
        targetDate,
        executedBy: 'system',
        actorRole: 'system',
        retryFailedOnly: true,
      });
      assert.equal(fmRetry.status, 'completed');
      assert.equal(fmRetry.failedCount, 0);
      assert.deepEqual(fmRetry.markedEmployeeIds, ['FM_1']);

      // 3. Multi-company CRON_SECRET continuation (>50 companies) + crash recovery + paused/failed company + overlapping lock
      // Clean any existing companies collection docs from previous test so we control exact count (55 companies)
      const existingCos = await db.collection('companies').select().get();
      for (let i = 0; i < existingCos.docs.length; i += 400) {
        const delB = db.batch();
        for (const d of existingCos.docs.slice(i, i + 400)) {
          delB.delete(d.ref);
        }
        await delB.commit();
      }
      await db.doc(`system_jobs/absence_processing_cron/runs/${periodKey}`).delete().catch(() => { });
      await db.doc(`system_jobs/absence_processing_cron/locks/${periodKey}`).delete().catch(() => { });

      for (let i = 1; i <= 55; i++) {
        const cid = `CRON_CO_${String(i).padStart(3, '0')}`;
        await db.doc(`companies/${cid}`).set({ companyId: cid, name: `Company ${i}` });
        await db.doc(`companies/${cid}/settings/attendance`).set({ companyId: cid, ...baseSettings });
        await db.doc(`companies/${cid}/employees/EMP_1`).set({
          companyId: cid,
          employeeId: 'EMP_1',
          fullName: `Emp ${i}`,
          role: 'employee',
          status: 'Active',
          joiningDate: '2026-01-01',
        });
      }

      // 3a. Simulate crash after CRON_CO_002 -> persistent cursor saves CRON_CO_002
      await assert.rejects(() =>
        runCronAbsenceProcessing({
          targetDate,
          periodKey,
          companyPageSize: 50,
          simulateCrashAfterCompanyId: 'CRON_CO_002',
        })
      );

      // While global cron lock is active, overlapping invocation returns 409 locked
      const overlapRes = makeRes();
      await handleAbsenceProcessing(
        {
          method: 'GET',
          headers: { authorization: 'Bearer s25-audit-cron-secret' },
          query: { targetDate, periodKey },
          body: {},
        },
        overlapRes
      );
      assert.equal(overlapRes.statusCode, 409);
      assert.equal(overlapRes.body.status, 'locked');

      // Expire global cron lock and resume via actual CRON_SECRET HTTP endpoint (processes next 50: 003..052)
      await db.doc(`system_jobs/absence_processing_cron/locks/${periodKey}`).set({ lockedUntilMs: Date.now() - 5000 }, { merge: true });

      const cronPage1Res = makeRes();
      await handleAbsenceProcessing(
        {
          method: 'GET',
          headers: { authorization: 'Bearer s25-audit-cron-secret' },
          query: { targetDate, periodKey },
          body: {},
        },
        cronPage1Res
      );
      assert.equal(cronPage1Res.statusCode, 200);
      assert.equal(cronPage1Res.body.status, 'paused_for_continuation');
      assert.equal(cronPage1Res.body.hasMoreCompanies, true);
      assert.equal(cronPage1Res.body.processedCompanies, 50);
      assert.equal(cronPage1Res.body.results[0].companyId, 'CRON_CO_003');
      assert.equal(cronPage1Res.body.results[49].companyId, 'CRON_CO_052');

      // 3b. Second CRON_SECRET HTTP call (no companyCursor param!) resumes from persisted cursor -> 053..055 -> completed!
      const cronPage2Res = makeRes();
      await handleAbsenceProcessing(
        {
          method: 'GET',
          headers: { authorization: 'Bearer s25-audit-cron-secret' },
          query: { targetDate, periodKey },
          body: {},
        },
        cronPage2Res
      );
      assert.equal(cronPage2Res.statusCode, 200);
      assert.equal(cronPage2Res.body.status, 'completed');
      assert.equal(cronPage2Res.body.hasMoreCompanies, false);
      assert.equal(cronPage2Res.body.processedCompanies, 3);
      assert.deepEqual(
        cronPage2Res.body.results.map((r) => r.companyId),
        ['CRON_CO_053', 'CRON_CO_054', 'CRON_CO_055']
      );

      // Verify all 55 companies marked EMP_1 absent exactly once
      for (let i = 1; i <= 55; i++) {
        const cid = `CRON_CO_${String(i).padStart(3, '0')}`;
        const att = await db.doc(`companies/${cid}/attendance/EMP_1_${targetDate}`).get();
        assert.equal(att.exists, true, `Expected Absent record for ${cid}`);
      }

      // 3c. Third CRON_SECRET call sees alreadyCompleted=true and does not restart from CRON_CO_001
      const cronDoneRes = makeRes();
      await handleAbsenceProcessing(
        {
          method: 'GET',
          headers: { authorization: 'Bearer s25-audit-cron-secret' },
          query: { targetDate, periodKey },
          body: {},
        },
        cronDoneRes
      );
      assert.equal(cronDoneRes.statusCode, 200);
      assert.equal(cronDoneRes.body.alreadyCompleted, true);
      assert.equal(cronDoneRes.body.processedCompanies, 0);

      // 4. Multi-company mixed states: paused company continuation + failed company retry via cron
      const mixPeriod = '2026-12-12';
      await db.doc(`companies/CRON_CO_001/employees/EMP_2`).set({
        companyId: 'CRON_CO_001',
        employeeId: 'EMP_2',
        fullName: 'Emp 2',
        role: 'employee',
        status: 'Active',
        joiningDate: '2026-01-01',
      });
      const mixRun1 = await runCronAbsenceProcessing({
        targetDate: mixPeriod,
        periodKey: mixPeriod,
        companyPageSize: 2,
        companyBatchSize: 1,
        companyMaxBatchesPerExecution: 1,
        simulateFailureForCompanyId: 'CRON_CO_002',
      });
      assert.equal(mixRun1.status, 'paused_for_continuation');
      assert.deepEqual(mixRun1.pausedCompanyIds, ['CRON_CO_001']);
      assert.deepEqual(mixRun1.failedCompanyIds, ['CRON_CO_002']);

      // Run 2 with only 3 companies total (delete 004..055 so test finishes fast): resumes CRON_CO_001 + processes 003
      const cleanupCos = await db.collection('companies').select().get();
      for (const d of cleanupCos.docs) {
        if (d.id > 'CRON_CO_003') await d.ref.delete();
      }
      const mixRun2 = await runCronAbsenceProcessing({
        targetDate: mixPeriod,
        periodKey: mixPeriod,
        companyPageSize: 10,
      });
      assert.equal(mixRun2.status, 'partial_failure'); // CRON_CO_002 still failed, so NOT completed!
      assert.deepEqual(mixRun2.pausedCompanyIds, []);
      assert.deepEqual(mixRun2.failedCompanyIds, ['CRON_CO_002']);
      const co1Emp2Att = await db.doc(`companies/CRON_CO_001/attendance/EMP_2_${mixPeriod}`).get();
      assert.equal(co1Emp2Att.exists, true, 'Paused CRON_CO_001 must resume and mark EMP_2');

      // Run 3 via CRON_SECRET HTTP retryFailedOnly -> retries CRON_CO_002 only, completes without duplicating CRON_CO_001
      const mixRetryRes = makeRes();
      await handleAbsenceProcessing(
        {
          method: 'POST',
          headers: { authorization: 'Bearer s25-audit-cron-secret' },
          query: {},
          body: { targetDate: mixPeriod, periodKey: mixPeriod, retryFailedOnly: true },
        },
        mixRetryRes
      );
      assert.equal(mixRetryRes.statusCode, 200);
      assert.equal(mixRetryRes.body.status, 'completed');
      assert.equal(mixRetryRes.body.processedCompanies, 1);
      assert.equal(mixRetryRes.body.results[0].companyId, 'CRON_CO_002');
      assert.deepEqual(mixRetryRes.body.failedCompanyIds, []);
      const co2Emp1Att = await db.doc(`companies/CRON_CO_002/attendance/EMP_1_${mixPeriod}`).get();
      assert.equal(co2Emp1Att.exists, true);
    } finally {
      if (prevCronSecret === undefined) {
        delete process.env.CRON_SECRET;
      } else {
        process.env.CRON_SECRET = prevCronSecret;
      }
    }
  }
);
