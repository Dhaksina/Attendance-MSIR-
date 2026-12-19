import test from 'node:test';
import assert from 'node:assert/strict';
import jitiFactory from 'jiti';

const jiti = jitiFactory(import.meta.url, { interopDefault: true });
const moneyEngine = jiti('../src/utils/moneyEngine.ts');
const claimsCurrency = jiti('../src/utils/claimsCurrency.ts');
const sharedServer = jiti('../api/claims/_shared.ts');

test('Phase 1D.2a Unit 1: Re-exports, legacy rupee-only, paise-only & dual-field reads', () => {
  // Verify re-exports across src/ & api/ match identically
  assert.equal(claimsCurrency.readMoneyPaise, moneyEngine.readMoneyPaise);
  assert.equal(claimsCurrency.readOptionalMoneyPaise, moneyEngine.readOptionalMoneyPaise);
  assert.equal(claimsCurrency.tryParseExactInputPaise, moneyEngine.tryParseExactInputPaise);
  assert.equal(sharedServer.readMoneyPaise, moneyEngine.readMoneyPaise);
  assert.equal(sharedServer.readOptionalMoneyPaise, moneyEngine.readOptionalMoneyPaise);
  assert.equal(sharedServer.validateDualMoneyInput, moneyEngine.validateDualMoneyInput);

  // 1. Legacy rupee-only records
  const legacyClaim = { totalApproved: 450.25, totalPaid: 1.005, grossSalary: 25000 };
  assert.equal(moneyEngine.readMoneyPaise(legacyClaim, 'totalApprovedPaise', 'totalApproved'), 45025);
  assert.equal(moneyEngine.readMoneyPaise(legacyClaim, 'totalPaidPaise', 'totalPaid'), 101);
  assert.equal(moneyEngine.readOptionalMoneyPaise(legacyClaim, 'grossSalaryPaise', 'grossSalary'), 2500000);
  assert.equal(moneyEngine.inspectDualMoneyField(legacyClaim, 'totalApprovedPaise', 'totalApproved').status, 'legacy_only');

  // 2. Paise-only records
  const paiseOnlyAdv = { issuedPaise: 500000, shortfallDuePaise: 0, approvedPaise: 12345 };
  assert.equal(moneyEngine.readMoneyPaise(paiseOnlyAdv, 'issuedPaise', 'issuedAmount'), 500000);
  assert.equal(moneyEngine.readMoneyPaise(paiseOnlyAdv, 'shortfallDuePaise', 'shortfallDueAmount'), 0);
  assert.equal(moneyEngine.readOptionalMoneyPaise(paiseOnlyAdv, 'approvedPaise', 'approvedAmount'), 12345);
  assert.equal(moneyEngine.inspectDualMoneyField(paiseOnlyAdv, 'issuedPaise', 'issuedAmount').status, 'paise_only');

  // 3. Matched dual-field records
  const matchedRec = {
    totalClaimed: 640.25,
    totalClaimedPaise: 64025,
    outstandingPayable: 0,
    outstandingPayablePaise: 0,
  };
  assert.equal(moneyEngine.readMoneyPaise(matchedRec, 'totalClaimedPaise', 'totalClaimed'), 64025);
  assert.equal(moneyEngine.readMoneyPaise(matchedRec, 'outstandingPayablePaise', 'outstandingPayable'), 0);
  assert.equal(moneyEngine.inspectDualMoneyField(matchedRec, 'totalClaimedPaise', 'totalClaimed').status, 'matched');

  // 4. Both missing / null -> optional returns undefined, required returns default (0 or custom defaultPaise)
  assert.equal(moneyEngine.readOptionalMoneyPaise({}, 'grossSalaryPaise', 'grossSalary'), undefined);
  assert.equal(moneyEngine.readOptionalMoneyPaise({ grossSalaryPaise: null, grossSalary: null }, 'grossSalaryPaise', 'grossSalary'), undefined);
  assert.equal(moneyEngine.readOptionalMoneyPaise(null, 'grossSalaryPaise', 'grossSalary'), undefined);
  assert.equal(moneyEngine.readMoneyPaise({}, 'totalPaidPaise', 'totalPaid'), 0);
  assert.equal(moneyEngine.readMoneyPaise({}, 'dailyRatePaise', 'dailyRate', { defaultPaise: 5000 }), 5000);
});

test('Phase 1D.2a Unit 2: Authoritative *Paise precedence, non-silent mismatch diagnostics & strict mode', () => {
  const captured = [];
  const conflictingDoc = {
    totalApprovedPaise: 35050,
    totalApproved: 300.0, // Stale or drifted legacy rupee field
  };

  // Inspection returns diagnostic without mutating or overwriting the record
  const inspected = moneyEngine.inspectDualMoneyField(conflictingDoc, 'totalApprovedPaise', 'totalApproved', {
    contextLabel: 'Claim MSIR_E1_2026-12',
  });
  assert.equal(inspected.ok, true);
  assert.equal(inspected.status, 'mismatch');
  assert.equal(inspected.paise, 35050); // Paise field is strictly authoritative
  assert.equal(inspected.mismatch.paiseValue, 35050);
  assert.equal(inspected.mismatch.legacyAsPaise, 30000);
  assert.equal(inspected.mismatch.deltaPaise, 5050);
  assert.equal(inspected.mismatch.source, 'paise_authoritative');
  assert.match(inspected.mismatch.message, /Dual money mismatch/);

  // readMoneyPaise returns authoritative paise AND invokes onMismatch diagnostic; object remains unmutated
  const resolved = moneyEngine.readMoneyPaise(conflictingDoc, 'totalApprovedPaise', 'totalApproved', {
    contextLabel: 'AuditRead',
    suppressConsoleWarn: true,
    onMismatch: (d) => captured.push(d),
  });
  assert.equal(resolved, 35050);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].deltaPaise, 5050);
  assert.equal(conflictingDoc.totalApprovedPaise, 35050);
  assert.equal(conflictingDoc.totalApproved, 300.0);

  // Strict mode throws instead of silently accepting mismatch
  assert.throws(
    () =>
      moneyEngine.readMoneyPaise(conflictingDoc, 'totalApprovedPaise', 'totalApproved', {
        strictOnMismatch: true,
        suppressConsoleWarn: true,
      }),
    /Dual money mismatch/
  );

  // Mismatch when legacy field is corrupt string while paise field exists
  const corruptLegacyWithPaise = { totalApprovedPaise: 10000, totalApproved: 'corrupt' };
  const resolvedCorrupt = moneyEngine.readMoneyPaise(corruptLegacyWithPaise, 'totalApprovedPaise', 'totalApproved', {
    suppressConsoleWarn: true,
    onMismatch: (d) => captured.push(d),
  });
  assert.equal(resolvedCorrupt, 10000);
  assert.equal(captured.length, 2);
  assert.equal(captured[1].legacyAsPaise, null);
  assert.equal(captured[1].deltaPaise, null);
});

test('Phase 1D.2a Unit 3: Corrupt stored values & Safe Integer Boundaries in Dual-Read', () => {
  // Non-integer paise in storage must throw (never silently round or fall back to legacy)
  assert.throws(
    () => moneyEngine.readMoneyPaise({ amountPaise: 12.5, amount: 12.5 }, 'amountPaise', 'amount'),
    /Invalid integer paise/
  );
  assert.throws(
    () => moneyEngine.readMoneyPaise({ amountPaise: Number.NaN }, 'amountPaise', 'amount'),
    /Invalid integer paise/
  );
  assert.throws(
    () => moneyEngine.readMoneyPaise({ amountPaise: '1000' }, 'amountPaise', 'amount'),
    /Invalid integer paise/
  );
  assert.throws(
    () => moneyEngine.readMoneyPaise({ amountPaise: Number.POSITIVE_INFINITY }, 'amountPaise', 'amount'),
    /Invalid integer paise/
  );
  assert.throws(
    () => moneyEngine.readMoneyPaise({ amountPaise: 1e20 }, 'amountPaise', 'amount'),
    /Invalid integer paise/
  );

  // Corrupt legacy rupee-only value must throw cleanly
  assert.throws(
    () => moneyEngine.readMoneyPaise({ amount: 'not-a-number' }, 'amountPaise', 'amount'),
    /Invalid legacy rupee/
  );
  assert.throws(
    () => moneyEngine.readMoneyPaise({ amount: Number.NaN }, 'amountPaise', 'amount'),
    /Invalid legacy rupee/
  );
  assert.throws(
    () => moneyEngine.readMoneyPaise({ amount: '1e999999999' }, 'amountPaise', 'amount'),
    /safe integer/
  );

  // Exact safe integer storage boundary passes cleanly
  assert.equal(
    moneyEngine.readMoneyPaise({ vPaise: Number.MAX_SAFE_INTEGER }, 'vPaise', 'v'),
    Number.MAX_SAFE_INTEGER
  );
  // maxPaise enforcement rejects above ceiling
  assert.throws(
    () =>
      moneyEngine.readMoneyPaise(
        { vPaise: moneyEngine.MAX_SINGLE_MONEY_PAISE + 1 },
        'vPaise',
        'v',
        { maxPaise: moneyEngine.MAX_SINGLE_MONEY_PAISE }
      ),
    /exceeds safe limit/
  );
});

test('Phase 1D.2a Unit 4: Strict Decimal Input Validation (tryParseExactInputPaise & validateDualMoneyInput)', () => {
  // Valid exact inputs
  assert.deepEqual(moneyEngine.tryParseExactInputPaise('0'), { ok: true, paise: 0 });
  assert.deepEqual(moneyEngine.tryParseExactInputPaise('123.45'), { ok: true, paise: 12345 });
  assert.deepEqual(moneyEngine.tryParseExactInputPaise('.5'), { ok: true, paise: 50 });
  assert.deepEqual(moneyEngine.tryParseExactInputPaise('5.'), { ok: true, paise: 500 });
  assert.deepEqual(moneyEngine.tryParseExactInputPaise('1.0000'), { ok: true, paise: 100 });
  assert.deepEqual(moneyEngine.tryParseExactInputPaise('1e-2'), { ok: true, paise: 1 });
  assert.deepEqual(moneyEngine.tryParseExactInputPaise(450.25), { ok: true, paise: 45025 });
  assert.deepEqual(
    moneyEngine.tryParseExactInputPaise(moneyEngine.MAX_SINGLE_MONEY_PAISE / 100),
    { ok: true, paise: moneyEngine.MAX_SINGLE_MONEY_PAISE }
  );

  // Strict rejection of >2 decimal places (sub-paisa)
  assert.equal(moneyEngine.tryParseExactInputPaise('1.005').ok, false);
  assert.equal(moneyEngine.tryParseExactInputPaise('12.345').ok, false);
  assert.equal(moneyEngine.tryParseExactInputPaise(12.345).ok, false);
  assert.equal(moneyEngine.tryParseExactInputPaise('1e-3').ok, false);

  // Rejection of negatives, zeros when disallowed, invalid types, commas, extreme exponents, over-ceiling
  assert.equal(moneyEngine.tryParseExactInputPaise(-10).ok, false);
  assert.deepEqual(moneyEngine.tryParseExactInputPaise(-10.5, { allowNegative: true }), { ok: true, paise: -1050 });
  assert.equal(moneyEngine.tryParseExactInputPaise(0, { allowZero: false }).ok, false);
  assert.equal(moneyEngine.tryParseExactInputPaise('').ok, false);
  assert.equal(moneyEngine.tryParseExactInputPaise('1,000.00').ok, false);
  assert.equal(moneyEngine.tryParseExactInputPaise(null).ok, false);
  assert.equal(moneyEngine.tryParseExactInputPaise(true).ok, false);
  assert.equal(moneyEngine.tryParseExactInputPaise('1e999999999').ok, false);
  assert.equal(moneyEngine.tryParseExactInputPaise('100000000.01').ok, false);

  // Dual API input validation
  assert.deepEqual(moneyEngine.validateDualMoneyInput(undefined, undefined), {
    ok: true,
    provided: false,
    paise: undefined,
  });
  assert.deepEqual(moneyEngine.validateDualMoneyInput(50000, undefined), {
    ok: true,
    provided: true,
    paise: 50000,
  });
  assert.deepEqual(moneyEngine.validateDualMoneyInput(undefined, 500), {
    ok: true,
    provided: true,
    paise: 50000,
  });
  assert.deepEqual(moneyEngine.validateDualMoneyInput(50025, 500.25), {
    ok: true,
    provided: true,
    paise: 50025,
  });

  // Conflicting API dual inputs must fail closed (never silently overwrite!)
  const conflict = moneyEngine.validateDualMoneyInput(50025, 500.26, { fieldName: 'amountPaid' });
  assert.equal(conflict.ok, false);
  assert.match(conflict.error, /Conflicting money inputs/);

  // Fractional paise input or >2 decimal rupee input rejected
  assert.equal(moneyEngine.validateDualMoneyInput(123.4, undefined).ok, false);
  assert.equal(moneyEngine.validateDualMoneyInput(undefined, '12.345').ok, false);
});
