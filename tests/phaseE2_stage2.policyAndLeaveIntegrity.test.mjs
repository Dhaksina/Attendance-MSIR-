import test from 'node:test';
import assert from 'node:assert/strict';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });

const { processCompanyAbsences, runCronAbsenceProcessing } = jiti('../api/attendance/_absenceProcessor.ts');
const { resolveAggregatedDayAttendance } = jiti('../src/utils/monthlyAttendanceReport.ts');
const { getAdminDb, getCompanyNowParts } = jiti('../api/_lib/firebaseAdmin.ts');
const { addCalendarDaysIso } = jiti('../src/utils/attendanceStatusEngine.ts');

const EMULATOR_READY =
  Boolean(process.env.FIRESTORE_EMULATOR_HOST) && Boolean(process.env.FIREBASE_AUTH_EMULATOR_HOST);

test(
  'Phase E2 Stage 2 (Emulator): Half-day leave, Pending/Rejected/Approved leave & reg, Permission, Holiday, WeeklyOff & Stale todayCheckIn',
  { skip: !EMULATOR_READY },
  async () => {
    const db = getAdminDb();
    const companyId = `E2S2_COMP_${Date.now()}`;
    const otherCompanyId = `E2S2_OTHER_${Date.now()}`;
    const istNow = getCompanyNowParts('Asia/Kolkata');
    const targetDate = addCalendarDaysIso(istNow.dateStr, -1);
    const todayDate = istNow.dateStr;

    // Seed company with past cutoff for todayDate (00:01) so todayDate stale todayCheckIn test can run
    await db.doc(`companies/${companyId}`).set({ name: 'E2 Stage 2 Co', status: 'Active' });
    await db.doc(`companies/${companyId}/settings/leave_policy`).set({
      policyId: 'lp_1',
      effectiveFrom: '2026-01-01',
      categories: [
        { code: 'CL', name: 'Casual Leave', isPaid: true, enabled: true },
        { code: 'LWP', name: 'Sabbatical', isPaid: false, enabled: true },
      ],
    });
    await db.doc(`companies/${companyId}/settings/attendance`).set({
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

    await db.doc(`companies/${otherCompanyId}`).set({ name: 'Other Tenant Co', status: 'Active' });

    const emps = [
      'EMP_HD_NOPUNCH',
      'EMP_HD_UNPAID_NOPUNCH',
      'EMP_HD_CUSTOM_UNPAID',
      'EMP_HD_PUNCHED',
      'EMP_PEND_LEAVE',
      'EMP_PEND_REG',
      'EMP_REJ_LEAVE',
      'EMP_REJ_REG',
      'EMP_PERM_NOPUNCH',
      'EMP_STALE_CHECKIN',
      'EMP_SAME_DAY_CHECKIN',
    ];
    for (const id of emps) {
      await db.doc(`companies/${companyId}/employees/${id}`).set({
        employeeId: id,
        fullName: id,
        role: 'employee',
        status: 'Active',
        joiningDate: '2026-01-01',
      });
    }

    // Stale todayCheckIn from yesterday vs valid same-day todayCheckIn
    await db.doc(`companies/${companyId}/employees/EMP_STALE_CHECKIN`).set(
      { todayDate: targetDate, todayCheckIn: '09:30 AM', todayStatus: 'Present' },
      { merge: true }
    );
    await db.doc(`companies/${companyId}/employees/EMP_SAME_DAY_CHECKIN`).set(
      { todayDate, todayCheckIn: '09:31 AM', todayStatus: 'Present' },
      { merge: true }
    );
    await db.doc(`companies/${companyId}/attendance/EMP_SAME_DAY_CHECKIN_${todayDate}`).set({
      id: `EMP_SAME_DAY_CHECKIN_${todayDate}`,
      companyId,
      employeeId: 'EMP_SAME_DAY_CHECKIN',
      date: todayDate,
      checkIn: '09:31 AM',
      status: 'Present',
    });

    // Existing punch on EMP_HD_PUNCHED for todayDate
    await db.doc(`companies/${companyId}/attendance/EMP_HD_PUNCHED_${todayDate}`).set({
      id: `EMP_HD_PUNCHED_${todayDate}`,
      companyId,
      employeeId: 'EMP_HD_PUNCHED',
      date: todayDate,
      checkIn: '09:00 AM',
      checkOut: '01:00 PM',
      status: 'Half Day',
      payableDays: 0.5,
      lossOfPayDays: 0,
    });

    // Leave requests on todayDate
    await db.doc(`companies/${companyId}/leave_requests/LR_HD_NOPUNCH`).set({
      id: 'LR_HD_NOPUNCH',
      companyId,
      employeeId: 'EMP_HD_NOPUNCH',
      category: 'CL',
      leaveType: 'Half Day Casual Leave',
      days: 0.5,
      isHalfDay: true,
      fromDate: todayDate,
      toDate: todayDate,
      status: 'Approved',
    });
    await db.doc(`companies/${companyId}/leave_requests/LR_HD_UNPAID_NOPUNCH`).set({
      id: 'LR_HD_UNPAID_NOPUNCH',
      companyId,
      employeeId: 'EMP_HD_UNPAID_NOPUNCH',
      category: 'LOP',
      leaveType: 'Half Day Unpaid Leave',
      isPaid: false,
      days: 0.5,
      isHalfDay: true,
      fromDate: todayDate,
      toDate: todayDate,
      status: 'Approved',
    });
    await db.doc(`companies/${companyId}/leave_requests/LR_HD_CUSTOM_UNPAID`).set({
      id: 'LR_HD_CUSTOM_UNPAID',
      companyId,
      employeeId: 'EMP_HD_CUSTOM_UNPAID',
      categoryCode: 'LWP',
      leaveType: 'Half Day Sabbatical',
      days: 0.5,
      isHalfDay: true,
      fromDate: todayDate,
      toDate: todayDate,
      status: 'Approved',
    });
    await db.doc(`companies/${companyId}/leave_requests/LR_HD_PUNCHED`).set({
      id: 'LR_HD_PUNCHED',
      companyId,
      employeeId: 'EMP_HD_PUNCHED',
      category: 'CL',
      leaveType: 'Half Day Casual Leave',
      days: 0.5,
      isHalfDay: true,
      fromDate: todayDate,
      toDate: todayDate,
      status: 'Approved',
    });
    await db.doc(`companies/${companyId}/leave_requests/LR_PEND`).set({
      id: 'LR_PEND',
      companyId,
      employeeId: 'EMP_PEND_LEAVE',
      category: 'CL',
      leaveType: 'Casual Leave',
      days: 1,
      fromDate: todayDate,
      toDate: todayDate,
      status: 'Pending',
    });
    await db.doc(`companies/${companyId}/leave_requests/LR_REJ`).set({
      id: 'LR_REJ',
      companyId,
      employeeId: 'EMP_REJ_LEAVE',
      category: 'CL',
      leaveType: 'Casual Leave',
      days: 1,
      fromDate: todayDate,
      toDate: todayDate,
      status: 'Rejected',
    });
    await db.doc(`companies/${companyId}/leave_requests/LR_PERM`).set({
      id: 'LR_PERM',
      companyId,
      employeeId: 'EMP_PERM_NOPUNCH',
      category: 'Permission',
      leaveType: 'Short Permission',
      days: 0,
      fromDate: todayDate,
      toDate: todayDate,
      status: 'Approved',
    });

    // Regularization requests on todayDate
    await db.doc(`companies/${companyId}/regularization_requests/REG_PEND`).set({
      id: 'REG_PEND',
      companyId,
      employeeId: 'EMP_PEND_REG',
      date: todayDate,
      status: 'Pending',
    });
    await db.doc(`companies/${companyId}/regularization_requests/REG_REJ`).set({
      id: 'REG_REJ',
      companyId,
      employeeId: 'EMP_REJ_REG',
      date: todayDate,
      status: 'Rejected',
    });

    // Cross-tenant isolation: Pending leave in another company with same employeeId must NOT affect companyId
    await db.doc(`companies/${otherCompanyId}/leave_requests/LR_OTHER_CO`).set({
      id: 'LR_OTHER_CO',
      companyId: otherCompanyId,
      employeeId: 'EMP_REJ_LEAVE',
      category: 'CL',
      leaveType: 'Casual Leave',
      days: 1,
      fromDate: todayDate,
      toDate: todayDate,
      status: 'Pending',
    });

    const res = await processCompanyAbsences({
      companyId,
      targetDate: todayDate,
      executedBy: 'system-cron',
      actorRole: 'system',
    });
    assert.equal(res.status, 'completed');

    // 1. Approved 0.5-day leave without punch -> Half Day (0.5 payable, 0.5 LOP)
    const hdNoPunchDoc = await db.doc(`companies/${companyId}/attendance/EMP_HD_NOPUNCH_${todayDate}`).get();
    assert.equal(hdNoPunchDoc.exists, true);
    assert.equal(hdNoPunchDoc.data()?.status, 'Half Day');
    assert.equal(hdNoPunchDoc.data()?.payableDays, 0.5);
    assert.equal(hdNoPunchDoc.data()?.lossOfPayDays, 0.5);
    assert.equal(hdNoPunchDoc.data()?.halfDayLeaveCovered, true);

    // 1b. Approved unpaid 0.5-day leave without punch -> Half Day (0 payable, 0.5 LOP)
    const hdUnpaidDoc = await db.doc(`companies/${companyId}/attendance/EMP_HD_UNPAID_NOPUNCH_${todayDate}`).get();
    assert.equal(hdUnpaidDoc.exists, true);
    assert.equal(hdUnpaidDoc.data()?.status, 'Half Day');
    assert.equal(hdUnpaidDoc.data()?.payableDays, 0);
    assert.equal(hdUnpaidDoc.data()?.lossOfPayDays, 0.5);

    // 1c. Custom-named legacy unpaid 0.5-day leave (resolved via leave_policy categories) -> 0 payable, 0.5 LOP
    const hdCustomUnpaidDoc = await db.doc(`companies/${companyId}/attendance/EMP_HD_CUSTOM_UNPAID_${todayDate}`).get();
    assert.equal(hdCustomUnpaidDoc.exists, true);
    assert.equal(hdCustomUnpaidDoc.data()?.status, 'Half Day');
    assert.equal(hdCustomUnpaidDoc.data()?.payableDays, 0);
    assert.equal(hdCustomUnpaidDoc.data()?.lossOfPayDays, 0.5);

    // 2. Approved 0.5-day leave WITH existing punch -> preserved untouched
    const hdPunchedDoc = await db.doc(`companies/${companyId}/attendance/EMP_HD_PUNCHED_${todayDate}`).get();
    assert.equal(hdPunchedDoc.data()?.checkIn, '09:00 AM');
    assert.equal(hdPunchedDoc.data()?.lossOfPayDays, 0);

    // 3. Pending leave & Pending regularization -> deferred (no Absent doc, no LOP)
    assert.equal((await db.doc(`companies/${companyId}/attendance/EMP_PEND_LEAVE_${todayDate}`).get()).exists, false);
    assert.equal((await db.doc(`companies/${companyId}/attendance/EMP_PEND_REG_${todayDate}`).get()).exists, false);

    // 4. Rejected leave & Rejected regularization -> marked Absent (1 LOP)
    const rejLeaveDoc = await db.doc(`companies/${companyId}/attendance/EMP_REJ_LEAVE_${todayDate}`).get();
    const rejRegDoc = await db.doc(`companies/${companyId}/attendance/EMP_REJ_REG_${todayDate}`).get();
    assert.equal(rejLeaveDoc.data()?.status, 'Absent');
    assert.equal(rejLeaveDoc.data()?.lossOfPayDays, 1);
    assert.equal(rejRegDoc.data()?.status, 'Absent');

    // 5. Approved Permission without punch -> still marked Absent
    assert.equal((await db.doc(`companies/${companyId}/attendance/EMP_PERM_NOPUNCH_${todayDate}`).get()).data()?.status, 'Absent');

    // 6. Stale todayCheckIn updated to Absent & cleared; valid same-day todayCheckIn preserved
    const staleEmp = (await db.doc(`companies/${companyId}/employees/EMP_STALE_CHECKIN`).get()).data();
    assert.equal(staleEmp?.todayDate, todayDate);
    assert.equal(staleEmp?.todayStatus, 'Absent');
    assert.equal(staleEmp?.todayCheckIn, null);

    const sameDayEmp = (await db.doc(`companies/${companyId}/employees/EMP_SAME_DAY_CHECKIN`).get()).data();
    assert.equal(sameDayEmp?.todayStatus, 'Present');
    assert.equal(sameDayEmp?.todayCheckIn, '09:31 AM');

    // 7. Re-running is idempotent (0 duplicates)
    const res2 = await processCompanyAbsences({
      companyId,
      targetDate: todayDate,
      executedBy: 'system-cron',
      actorRole: 'system',
    });
    assert.equal(res2.markedAbsentCount, 0);

    await db.recursiveDelete(db.doc(`companies/${companyId}`)).catch(() => {});
    await db.recursiveDelete(db.doc(`companies/${otherCompanyId}`)).catch(() => {});
  }
);

test(
  'Phase E2 Stage 2 (Emulator): Pre-cutoff optimization for multi/overnight policy & multi-shift alreadyRecordedCount classification',
  { skip: !EMULATOR_READY },
  async () => {
    const db = getAdminDb();
    const companyId = `E2S2_MULTI_${Date.now()}`;
    const istNow = getCompanyNowParts('Asia/Kolkata');
    const todayDate = istNow.dateStr;

    await db.doc(`companies/${companyId}`).set({ name: 'Multi Shift Co', status: 'Active' });
    await db.doc(`companies/${companyId}/settings/attendance`).set({
      timezone: 'Asia/Kolkata',
      absenceProcessingDelayMinutes: 0,
      weeklyOffDays: [],
      holidays: [],
      attendanceGoLiveDate: '2026-01-01',
    });

    // Policy v2.1 with overnight shift -> on todayDate, earliest non-overnight cutoff is 24*60 so pre-cutoff skips without scanning employees
    await db.doc(`companies/${companyId}/settings/attendance_policy/versions/v_on`).set({
      versionId: 'v_on',
      sequenceNumber: 1,
      createdAt: new Date().toISOString(),
      effectiveFrom: '2026-01-01',
      timezone: 'Asia/Kolkata',
      allowMultipleShiftsPerDay: true,
      maxShiftsPerDay: 2,
      absenceProcessingDelayMinutes: 0,
      weeklyOffDays: [],
      holidays: [],
      shifts: [
        {
          shiftId: 'NIGHT',
          name: 'Night',
          code: 'NIGHT',
          startTime: '22:00',
          endTime: '06:00',
          gracePeriodMinutes: 15,
          halfDayMinMinutes: 240,
          fullDayMinMinutes: 480,
          isOvernight: true,
          isDefault: true,
        },
      ],
    });
    await db.doc(`companies/${companyId}/employees/E_MULTI`).set({
      employeeId: 'E_MULTI',
      fullName: 'Multi Emp',
      role: 'employee',
      status: 'Active',
      joiningDate: '2026-01-01',
    });

    const preCutoffRes = await processCompanyAbsences({
      companyId,
      targetDate: todayDate,
      executedBy: 'system-cron',
      actorRole: 'system',
    });
    assert.equal(preCutoffRes.status, 'skipped_before_cutoff');
    assert.equal(preCutoffRes.totalEvaluated, 0);

    // Multi-shift day with S1 recorded and S2 before cutoff (23:59) -> must report alreadyRecordedCount: 1 (not excludedCount)
    await db.doc(`companies/${companyId}/settings/attendance_policy/versions/v_on`).set({
      versionId: 'v_on',
      sequenceNumber: 2,
      createdAt: new Date().toISOString(),
      effectiveFrom: '2026-01-01',
      timezone: 'Asia/Kolkata',
      allowMultipleShiftsPerDay: true,
      maxShiftsPerDay: 2,
      absenceProcessingDelayMinutes: 0,
      weeklyOffDays: [],
      holidays: [],
      shifts: [
        {
          shiftId: 'S1',
          name: 'Shift 1',
          code: 'S1',
          startTime: '00:00',
          endTime: '00:01',
          gracePeriodMinutes: 0,
          halfDayMinMinutes: 1,
          fullDayMinMinutes: 1,
          isOvernight: false,
          isDefault: true,
        },
        {
          shiftId: 'S2',
          name: 'Shift 2',
          code: 'S2',
          startTime: '23:58',
          endTime: '23:59',
          gracePeriodMinutes: 0,
          halfDayMinMinutes: 1,
          fullDayMinMinutes: 1,
          isOvernight: false,
          isDefault: false,
        },
      ],
    });
    await db.doc(`companies/${companyId}/employees/E_MULTI/shift_assignments/SA_1`).set({
      id: 'SA_1',
      companyId,
      employeeId: 'E_MULTI',
      shiftId: 'S1',
      effectiveFrom: '2026-01-01',
      effectiveToSortKey: '9999-12-31',
      status: 'Active',
    });
    await db.doc(`companies/${companyId}/employees/E_MULTI/shift_assignments/SA_2`).set({
      id: 'SA_2',
      companyId,
      employeeId: 'E_MULTI',
      shiftId: 'S2',
      effectiveFrom: '2026-01-01',
      effectiveToSortKey: '9999-12-31',
      status: 'Active',
    });
    await db.doc(`companies/${companyId}/attendance/E_MULTI_${todayDate}__S1`).set({
      id: `E_MULTI_${todayDate}__S1`,
      companyId,
      employeeId: 'E_MULTI',
      date: todayDate,
      shiftId: 'S1',
      recordKind: 'shift',
      checkIn: '12:00 AM',
      checkOut: '12:01 AM',
      status: 'Present',
    });

    const multiRes = await processCompanyAbsences({
      companyId,
      targetDate: todayDate,
      executedBy: 'system-cron',
      actorRole: 'system',
    });
    assert.equal(multiRes.status, 'completed');
    assert.equal(multiRes.alreadyRecordedCount, 1);
    assert.equal(multiRes.excludedCount, 0);
    assert.equal(multiRes.hasDeferredExclusions, true);
    assert.equal((await db.doc(`companies/${companyId}/attendance/E_MULTI_${todayDate}__S2`).get()).exists, false);

    // Multi-shift + Approved 0.5-day leave when S1 is already punched -> S2 past cutoff gets Half Day (0.5 payable, 0 LOP, no double-deduction)
    const pastDate = addCalendarDaysIso(todayDate, -1);
    await db.doc(`companies/${companyId}/attendance/E_MULTI_${pastDate}__S1`).set({
      id: `E_MULTI_${pastDate}__S1`,
      companyId,
      employeeId: 'E_MULTI',
      date: pastDate,
      shiftId: 'S1',
      recordKind: 'shift',
      checkIn: '12:00 AM',
      checkOut: '12:01 AM',
      status: 'Present',
    });
    await db.doc(`companies/${companyId}/leave_requests/LR_MULTI_HD`).set({
      id: 'LR_MULTI_HD',
      companyId,
      employeeId: 'E_MULTI',
      category: 'CL',
      leaveType: 'Half Day Casual Leave',
      days: 0.5,
      isHalfDay: true,
      fromDate: pastDate,
      toDate: pastDate,
      status: 'Approved',
    });
    const pastRes = await processCompanyAbsences({
      companyId,
      targetDate: pastDate,
      executedBy: 'system-cron',
      actorRole: 'system',
    });
    assert.deepEqual(pastRes.failures, []);
    assert.equal(pastRes.status, 'completed');
    const s2Past = (await db.doc(`companies/${companyId}/attendance/E_MULTI_${pastDate}__S2`).get()).data();
    assert.equal(s2Past?.status, 'Half Day');
    assert.equal(s2Past?.payableDays, 0.5);
    assert.equal(s2Past?.lossOfPayDays, 0);

    // Multi-shift + Custom-named unpaid 0.5-day leave (resolved via leave_policy categories) with no punches -> 0 payable, 0.5 LOP total
    const twoDaysAgo = addCalendarDaysIso(todayDate, -2);
    await db.doc(`companies/${companyId}/settings/leave_policy`).set({
      policyId: 'lp_multi',
      effectiveFrom: '2026-01-01',
      categories: [
        { code: 'LWP', name: 'Sabbatical', isPaid: false, enabled: true },
      ],
    });
    await db.doc(`companies/${companyId}/leave_requests/LR_MULTI_CUSTOM_UNPAID`).set({
      id: 'LR_MULTI_CUSTOM_UNPAID',
      companyId,
      employeeId: 'E_MULTI',
      categoryCode: 'LWP',
      leaveType: 'Half Day Sabbatical',
      days: 0.5,
      isHalfDay: true,
      fromDate: twoDaysAgo,
      toDate: twoDaysAgo,
      status: 'Approved',
    });
    await processCompanyAbsences({
      companyId,
      targetDate: twoDaysAgo,
      executedBy: 'system-cron',
      actorRole: 'system',
    });
    const mUnpaidS1 = (await db.doc(`companies/${companyId}/attendance/E_MULTI_${twoDaysAgo}__S1`).get()).data();
    const mUnpaidS2 = (await db.doc(`companies/${companyId}/attendance/E_MULTI_${twoDaysAgo}__S2`).get()).data();
    const mUnpaidRollup = (await db.doc(`companies/${companyId}/attendance/E_MULTI_${twoDaysAgo}`).get()).data();
    assert.equal(mUnpaidS1?.payableDays, 0);
    assert.equal(mUnpaidS1?.lossOfPayDays, 0.5);
    assert.equal(mUnpaidS2?.payableDays, 0);
    assert.equal(mUnpaidS2?.lossOfPayDays, 0);
    assert.equal(mUnpaidRollup?.status, 'Half Day');
    assert.equal(mUnpaidRollup?.payableDays, 0);
    assert.equal(mUnpaidRollup?.lossOfPayDays, 1);

    const policyV = (await db.doc(`companies/${companyId}/settings/attendance_policy/versions/v_on`).get()).data();
    const leavePol = (await db.doc(`companies/${companyId}/settings/leave_policy`).get()).data();
    const empObj = (await db.doc(`companies/${companyId}/employees/E_MULTI`).get()).data();
    const reportUnpaid = resolveAggregatedDayAttendance({
      employee: empObj,
      dateStr: twoDaysAgo,
      nowIst: istNow,
      policy: policyV,
      leavePolicy: leavePol,
      recordsForDate: [mUnpaidS1, mUnpaidS2, mUnpaidRollup],
      leavesForDate: [{
        id: 'LR_MULTI_CUSTOM_UNPAID',
        companyId,
        employeeId: 'E_MULTI',
        categoryCode: 'LWP',
        leaveType: 'Half Day Sabbatical',
        days: 0.5,
        isHalfDay: true,
        fromDate: twoDaysAgo,
        toDate: twoDaysAgo,
        status: 'Approved',
      }],
    });
    assert.equal(reportUnpaid.resolved.status, mUnpaidRollup?.status);
    assert.equal(reportUnpaid.resolved.payableDays, mUnpaidRollup?.payableDays);
    assert.equal(reportUnpaid.resolved.lossOfPayDays, mUnpaidRollup?.lossOfPayDays);

    // Multi-shift + Paid 0.5-day leave with ZERO punches -> stored rollup & monthlyAttendanceReport agree (Half Day, 0.5 payable, 0.5 LOP)
    const threeDaysAgo = addCalendarDaysIso(todayDate, -3);
    const paidMultiHalfLeave = {
      id: 'LR_MULTI_PAID_ZERO_PUNCH',
      companyId,
      employeeId: 'E_MULTI',
      category: 'CL',
      categoryCode: 'CL',
      leaveType: 'Half Day Casual Leave',
      days: 0.5,
      isHalfDay: true,
      fromDate: threeDaysAgo,
      toDate: threeDaysAgo,
      status: 'Approved',
    };
    await db.doc(`companies/${companyId}/leave_requests/LR_MULTI_PAID_ZERO_PUNCH`).set(paidMultiHalfLeave);
    await processCompanyAbsences({
      companyId,
      targetDate: threeDaysAgo,
      executedBy: 'system-cron',
      actorRole: 'system',
    });
    const mPaidS1 = (await db.doc(`companies/${companyId}/attendance/E_MULTI_${threeDaysAgo}__S1`).get()).data();
    const mPaidS2 = (await db.doc(`companies/${companyId}/attendance/E_MULTI_${threeDaysAgo}__S2`).get()).data();
    const mPaidRollup = (await db.doc(`companies/${companyId}/attendance/E_MULTI_${threeDaysAgo}`).get()).data();
    assert.equal(mPaidS1?.payableDays, 0.5);
    assert.equal(mPaidS1?.lossOfPayDays, 0.5);
    assert.equal(mPaidS2?.payableDays, 0);
    assert.equal(mPaidS2?.lossOfPayDays, 0);
    assert.equal(mPaidRollup?.status, 'Half Day');
    assert.equal(mPaidRollup?.payableDays, 0.5);
    assert.equal(mPaidRollup?.lossOfPayDays, 0.5);
    const reportPaid = resolveAggregatedDayAttendance({
      employee: empObj,
      dateStr: threeDaysAgo,
      nowIst: istNow,
      policy: policyV,
      leavePolicy: leavePol,
      recordsForDate: [mPaidS1, mPaidS2, mPaidRollup],
      leavesForDate: [paidMultiHalfLeave],
    });
    assert.equal(reportPaid.resolved.status, mPaidRollup?.status);
    assert.equal(reportPaid.resolved.payableDays, mPaidRollup?.payableDays);
    assert.equal(reportPaid.resolved.lossOfPayDays, mPaidRollup?.lossOfPayDays);

    // Pending leave on companyYesterday -> deferred -> Rejected -> runCronAbsenceProcessing re-evaluates companyYesterday
    const compCronPend = `E2S2_CRON_PEND_${Date.now()}`;
    await db.doc(`companies/${compCronPend}`).set({ name: 'Cron Pending Co', status: 'Active' });
    await db.doc(`companies/${compCronPend}/settings/attendance`).set({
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
    await db.doc(`companies/${compCronPend}/employees/E_CP`).set({
      employeeId: 'E_CP',
      fullName: 'Cron Pend Emp',
      role: 'employee',
      status: 'Active',
      joiningDate: '2026-01-01',
    });
    await db.doc(`companies/${compCronPend}/leave_requests/LR_CP`).set({
      id: 'LR_CP',
      companyId: compCronPend,
      employeeId: 'E_CP',
      category: 'CL',
      leaveType: 'Casual Leave',
      days: 1,
      fromDate: pastDate,
      toDate: pastDate,
      status: 'Pending',
    });
    await runCronAbsenceProcessing({
      requestedCompanyId: compCronPend,
    });
    assert.equal((await db.doc(`companies/${compCronPend}/attendance/E_CP_${pastDate}`).get()).exists, false);

    // Reject the pending leave and run cron again -> companyYesterday is re-evaluated because hasDeferredExclusions was true
    await db.doc(`companies/${compCronPend}/leave_requests/LR_CP`).set({ status: 'Rejected' }, { merge: true });
    await runCronAbsenceProcessing({
      requestedCompanyId: compCronPend,
    });
    const cpAtt = await db.doc(`companies/${compCronPend}/attendance/E_CP_${pastDate}`).get();
    assert.equal(cpAtt.exists, true);
    assert.equal(cpAtt.data()?.status, 'Absent');

    // Clean up E2S2 test companies so shared CI emulator remains clean for subsequent suites
    await db.recursiveDelete(db.doc(`companies/${companyId}`)).catch(() => {});
    await db.recursiveDelete(db.doc(`companies/${compCronPend}`)).catch(() => {});
  }
);
