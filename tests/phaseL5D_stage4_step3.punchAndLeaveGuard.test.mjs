import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import jitiPkg from 'jiti';

const jiti = jitiPkg(import.meta.url, { interopDefault: true });
const {
  createPunchAttemptCoordinator,
  generatePunchIdempotencyKey,
  isDefinitivePunchRejection,
  isValidPunchIdempotencyKey,
} = jiti('../src/utils/punchReliability.ts');

const ROOT = process.cwd();
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('L5-D.4 Step 3: Idempotency key format is 8-64 chars matching [A-Za-z0-9_-]', () => {
  for (const action of ['check-in', 'check-out']) {
    for (let i = 0; i < 10; i++) {
      const k = generatePunchIdempotencyKey(action);
      assert.equal(isValidPunchIdempotencyKey(k), true, `Invalid key format: ${k}`);
      assert.ok(k.length >= 8 && k.length <= 64, `Length out of bounds: ${k.length}`);
      assert.match(k, /^[A-Za-z0-9_-]{8,64}$/);
    }
  }
});

test('L5-D.4 Step 3: Rapid double-tap check-in and check-out are synchronously blocked while in-flight', () => {
  const coord = createPunchAttemptCoordinator();
  const firstIn = coord.beginAttempt('check-in', 'SHIFT_1');
  assert.equal(firstIn.allowed, true);
  assert.equal(coord.isInFlight(), true);

  const dupIn = coord.beginAttempt('check-in', 'SHIFT_1');
  assert.equal(dupIn.allowed, false, 'Concurrent check-in must be rejected synchronously');
  coord.completeSuccess();
  assert.equal(coord.isInFlight(), false);

  const firstOut = coord.beginAttempt('check-out', 'SHIFT_1');
  assert.equal(firstOut.allowed, true);
  const dupOut = coord.beginAttempt('check-out', 'SHIFT_1');
  assert.equal(dupOut.allowed, false, 'Concurrent check-out must be rejected synchronously');
  coord.completeSuccess();
});

test('L5-D.4 Step 3: Key is reused across ambiguous network/5xx/408 failures and reset after confirmed success', () => {
  const coord = createPunchAttemptCoordinator();
  const a1 = coord.beginAttempt('check-in', 'GEN');
  assert.equal(a1.allowed, true);

  // Ambiguous network error (no HTTP status)
  coord.completeFailure(new TypeError('Failed to fetch'), true);
  assert.equal(coord.getPendingKey(), a1.idempotencyKey);

  // Retry must reuse the exact same key
  const retry1 = coord.beginAttempt('check-in', 'GEN');
  assert.equal(retry1.allowed, true);
  assert.equal(retry1.idempotencyKey, a1.idempotencyKey);

  // Ambiguous 503 gateway error
  coord.completeFailure(Object.assign(new Error('Service Unavailable'), { status: 503 }), true);
  assert.equal(coord.getPendingKey(), a1.idempotencyKey);

  // Ambiguous 408 timeout
  coord.completeFailure(Object.assign(new Error('Request Timeout'), { status: 408 }), true);
  assert.equal(coord.getPendingKey(), a1.idempotencyKey);

  // Retry succeeds -> key is cleared, next punch gets a new key
  const retry2 = coord.beginAttempt('check-in', 'GEN');
  assert.equal(retry2.allowed, true);
  assert.equal(retry2.idempotencyKey, a1.idempotencyKey);
  coord.completeSuccess();
  assert.equal(coord.getPendingKey(), null);

  const nextPunch = coord.beginAttempt('check-in', 'GEN');
  assert.equal(nextPunch.allowed, true);
  assert.notEqual(nextPunch.idempotencyKey, a1.idempotencyKey);
  coord.completeSuccess();
});

test('L5-D.4 Step 3: Definitive 4xx rejection clears key so next attempt gets a fresh key', () => {
  const coord = createPunchAttemptCoordinator();
  const a1 = coord.beginAttempt('check-out');
  assert.equal(a1.allowed, true);

  const err400 = Object.assign(new Error('Geofence violation'), { status: 400 });
  assert.equal(isDefinitivePunchRejection(err400), true);
  coord.completeFailure(err400, true);
  assert.equal(coord.getPendingKey(), null);

  const a2 = coord.beginAttempt('check-out');
  assert.equal(a2.allowed, true);
  assert.notEqual(a2.idempotencyKey, a1.idempotencyKey);
  coord.completeSuccess();
});

test('L5-D.4 Step 3: AttendanceContext wires punchCoordinatorRef and passes idempotencyKey on checkIn/checkOut', () => {
  const src = read('src/context/AttendanceContext.tsx');
  assert.ok(src.includes('createPunchAttemptCoordinator'));
  assert.ok(src.includes("punchCoordinatorRef.current!.beginAttempt('check-in'"));
  assert.ok(src.includes("punchCoordinatorRef.current!.beginAttempt('check-out'"));
  assert.ok(src.includes('idempotencyKey: attempt.idempotencyKey'));
  assert.ok(src.includes('punchCoordinatorRef.current!.completeSuccess()'));
  assert.ok(src.includes('punchCoordinatorRef.current!.completeFailure(err, apiCalled)'));
});

test('L5-D.4 Step 3: LeaveManagementPage.handleSubmit has top-level isSubmitting + ref guard preventing duplicate attachment/applyLeave', () => {
  const src = read('src/pages/LeaveManagementPage.tsx');
  const idx = src.indexOf('const handleSubmit = async (e: React.FormEvent) => {');
  assert.ok(idx !== -1, 'handleSubmit must exist');
  const head = src.slice(idx, idx + 300);
  assert.ok(
    head.includes('if (isSubmitting || submitInFlightRef.current) return;'),
    'handleSubmit must guard against duplicate submissions at the very top'
  );
  assert.ok(head.includes('submitInFlightRef.current = true;'), 'handleSubmit must lock submitInFlightRef synchronously');
  assert.ok(head.includes('setIsSubmitting(true);'), 'handleSubmit must set isSubmitting synchronously');

  const submitEnd = src.indexOf('const handleCancelLeave =', idx);
  const body = src.slice(idx, submitEnd);
  assert.ok(body.includes('submitInFlightRef.current = false;'), 'finally must reset submitInFlightRef');
  assert.ok(body.includes('setIsSubmitting(false);'), 'finally must reset isSubmitting');
  assert.equal(body.match(/uploadLeaveAttachmentFile\(/g)?.length, 1, 'Attachment upload must appear once in handleSubmit');
  assert.equal(body.match(/applyLeave\(/g)?.length, 1, 'applyLeave must appear once in handleSubmit');
});
