import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fulfilmentCheckAllowed, runFulfilmentCheck, runRefundCheck } from '../src/lib/fulfilment-check.ts';
import handler from '../netlify/functions/fulfilment-check.ts';

const code = 'c'.repeat(48);
const now = Date.parse('2026-12-24T16:00:00Z');
const env = { FULFILMENT_CHECK_SHA256: createHash('sha256').update(code).digest('hex'), FULFILMENT_CHECK_EMAIL: 'check@example.com', FULFILMENT_CHECK_EXPIRES: '2026-12-24T20:00:00Z' };

test('delivery check is off by default and needs the exact code, in time', () => {
  assert.equal(fulfilmentCheckAllowed(code, {}, now), null);
  assert.equal(fulfilmentCheckAllowed(code, env, now), 'check@example.com');
  for (const bad of [undefined, '', 'c'.repeat(47), 'd'.repeat(48)]) assert.equal(fulfilmentCheckAllowed(bad, env, now), null);
  assert.equal(fulfilmentCheckAllowed(code, env, Date.parse('2026-12-24T20:00:00Z')), null);
  assert.equal(fulfilmentCheckAllowed(code, { ...env, FULFILMENT_CHECK_EXPIRES: '2026-12-26T16:00:00Z' }, now), null);
  for (const key of Object.keys(env)) assert.equal(fulfilmentCheckAllowed(code, { ...env, [key]: undefined }, now), null);
});

test('the endpoint answers 404 while switched off', async () => {
  const r = await handler(new Request('https://x.test/', { method: 'POST', headers: { 'x-fulfilment-check': code } }));
  assert.equal(r.status, 404);
});

test('partial failure, recovery and repeat: Reader granted once, one enrolment, no secret returned', async () => {
  const real = globalThis.fetch; const calls = [];
  const fake = async (url, init) => {
    const auth = init.headers.Authorization; const body = JSON.parse(init.body);
    if (String(url).includes('/api/bundles/enroll')) {
      calls.push(['lms', auth, body.order_id]);
      if (auth !== 'Bearer real-lms-key') return Response.json({ error: 'Unauthorized' }, { status: 401 });
      return Response.json({ success: true, enrollment_id: 'enr-1', already_enrolled: calls.filter((c) => c[1] === 'Bearer real-lms-key').length > 1, access_expires_at: '2027-12-24T00:00:00Z' });
    }
    calls.push(['reader', '', body.order_id]);
    return Response.json({ ok: true, entitlement_id: 'ent-1', status: 'pending', claim_url: 'https://arabic.peregrineacademy.in/claim?token=t' });
  };
  globalThis.fetch = fake;
  try {
    const opts = { lmsApiUrl: 'https://learn.peregrineacademy.in', lmsApiKey: 'real-lms-key', readerApiUrl: 'https://arabic.peregrineacademy.in', handoffSecret: 's'.repeat(40) };
    const out = await runFulfilmentCheck(code, 'check@example.com', opts, fake);
    assert.equal(out.afterFailure.status, 'partially_provisioned');
    assert.equal(out.afterRetry.status, 'fulfilled');
    assert.deepEqual([out.passed, out.repeat.alreadyEnrolled, out.repeat.sameEnrolment, out.repeat.accessExpiresAt], [true, true, true, '2027-12-24T00:00:00Z']);
    assert.equal(calls.filter((c) => c[0] === 'reader').length, 1);
    assert.equal(new Set(calls.map((c) => c[2])).size, 1);
    assert.doesNotMatch(JSON.stringify(out), /real-lms-key|ssss|token=/);
  } finally { globalThis.fetch = real; }
});

test('refund step removes both accesses for the same order and fails if either can be granted again', async () => {
  const real = globalThis.fetch;
  const opts = { lmsApiUrl: 'https://learn.peregrineacademy.in', lmsApiKey: 'real-lms-key', readerApiUrl: 'https://arabic.peregrineacademy.in', handoffSecret: 's'.repeat(40) };
  try {
    for (const blocksRegrant of [true, false]) {
      const revoked = [];
      const fake = async (url, init) => {
        const u = String(url); const body = JSON.parse(init.body);
        if (u.includes('/api/bundles/revoke')) { revoked.push(['lms', body.order_id]); return Response.json({ success: true, outcome: 'revoked' }); }
        if (u.includes('action=revoke')) { revoked.push(['reader', body.order_id]); return Response.json({ ok: true, revoked: true }); }
        if (blocksRegrant) return Response.json({ error: 'revoked' }, { status: 409 });
        return Response.json({ success: true, enrollment_id: 'e', ok: true, entitlement_id: 'x', status: 'granted' });
      };
      globalThis.fetch = fake;
      const out = await runRefundCheck(code, 'check@example.com', opts, fake);
      assert.equal(out.passed, blocksRegrant);
      assert.deepEqual(out.items.map((i) => i.removed), [true, true]);
      assert.deepEqual(revoked.map((r) => r[0]), ['lms', 'reader']);
      assert.equal(new Set(revoked.map((r) => r[1])).size, 1);
    }
  } finally { globalThis.fetch = real; }
});
