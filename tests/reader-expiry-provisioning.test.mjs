// The end date sent to the Reader. The Reader is simulated: no live service is contacted.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { buildOrderEmail } from '../src/lib/email.ts';
import { executeOrderProvisioning } from '../src/lib/provisioning/orchestrator.ts';

const SECRET = 'test-bundle-secret-that-is-at-least-32-chars', realFetch = globalThis.fetch;
const opts = { readerApiUrl: 'https://arabic.peregrineacademy.in', handoffSecret: SECRET, simulate: false };
let sent, answer; const prior = process.env.STOREFRONT_SIMULATE_FULFILLMENT;
before(() => { delete process.env.STOREFRONT_SIMULATE_FULFILLMENT; process.env.READER_END_DATES_ENABLED = 'true'; globalThis.fetch = async (url, init) => { sent = { url, headers: init.headers, body: JSON.parse(init.body) }; return new Response(JSON.stringify(answer(sent.body)), { status: 200 }); }; });
after(() => { delete process.env.READER_END_DATES_ENABLED; globalThis.fetch = realFetch; if (prior !== undefined) process.env.STOREFRONT_SIMULATE_FULFILLMENT = prior; });
const order = (metadata, sku = 'SKU_BOOK_KHALIJI_STORIES') => ({ id: '7f7f2f22-8d8f-4e9b-a1b2-1234567890ab', orderNumber: 'T', customerEmail: 'A@example.com', customerName: 'A', sku, amountInr: 249.5, currency: 'INR', status: 'paid', createdAt: '2026-12-26T09:50:00.000Z', updatedAt: '2026-12-26T10:00:00.000Z', paymentVerifiedAt: '2026-12-26T10:00:00.000Z', metadata,
  items: [{ id: 'i', sku: 'SKU_BOOK_KHALIJI_STORIES', name: 'Reader', targetPlatform: 'BOOK_READER', unitPriceInr: 249.5, quantity: 1, provisioningStatus: 'pending', retryCount: 0 }] });
const ok = (body) => ({ ok: true, entitlement_id: 'e', status: 'pending', access_expires_at: body.access_expires_at ?? null });
const signature = (lines) => createHmac('sha256', SECRET).update(lines.join('\n')).digest('hex');
const base = () => [sent.headers['x-bundle-timestamp'], 'grant', sent.body.order_id, sent.body.lms_user_id, 'a@example.com', 'khaliji-book'];

test('a one-year order sends a signed end date, one year after the verified payment', async () => {
  answer = ok; const r = await executeOrderProvisioning(order({ readerAccess: 'one_year' }), opts);
  assert.equal(r.allSucceeded, true); assert.equal(sent.body.access_expires_at, '2027-12-26T10:00:00.000Z');
  assert.equal(sent.headers['x-bundle-signature'], signature([...base(), 'access_expires_at=2027-12-26T10:00:00.000Z']));
});
test('earlier orders send no end date and the same signature as today', async () => {
  answer = ok;
  for (const o of [order({}), order({}, 'SKU_BUNDLE_ALL_IN_ONE'), order(undefined)]) {
    const r = await executeOrderProvisioning(o, opts); assert.equal(r.allSucceeded, true);
    assert.equal('access_expires_at' in sent.body, false); assert.equal(sent.headers['x-bundle-signature'], signature(base()));
  }
});
test('a Reader that ignores the end date is not counted as delivered', async () => {
  answer = () => ({ ok: true, entitlement_id: 'e', status: 'pending' });
  const r = await executeOrderProvisioning(order({ readerAccess: 'one_year' }), opts);
  assert.equal(r.allSucceeded, false); assert.equal(r.order.status, 'failed'); assert.match(r.order.items[0].lastError, /end date/);
});

// One Package order, delivered to both services: each stand-in records what it was sent.
const pkg = (paidAt = '2026-12-26T10:00:00.000Z') => { const o = order({ readerAccess: 'one_year' }, 'SKU_BUNDLE_ALL_IN_ONE'); return { ...o, paymentVerifiedAt: paidAt, items: [{ ...o.items[0], id: 'c', sku: 'SKU_LMS_SPOKEN_ARABIC', name: 'Course', targetPlatform: 'LMS' }, o.items[0]] }; };
const both = { ...opts, lmsApiUrl: 'https://learn.peregrineacademy.in', lmsApiKey: 'key-for-tests' };
const calls = []; const each = (body) => { calls.push(sent); return sent.url.includes('/api/bundles/enroll') ? { success: true, enrollment_id: 'n', access_expires_at: body.access_expires_at.replace('Z', '+00:00') } : ok(body); };
test('Package: the Course and the Reader get the same end date, one year from the payment, however late delivery runs', async () => {
  answer = each; calls.length = 0; const r = await executeOrderProvisioning(pkg(), both);
  assert.equal(r.allSucceeded, true); assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((c) => c.body.access_expires_at), ['2027-12-26T10:00:00.000Z', '2027-12-26T10:00:00.000Z']);
  assert.deepEqual(r.order.items.map((i) => i.accessExpiresAt), ['2027-12-26T10:00:00.000Z', '2027-12-26T10:00:00.000Z']);
  const mail = buildOrderEmail(r.order).text; assert.equal(mail.match(/access until 26 December 2027/g).length, 2);
});
test('a retry or repeated webhook sends the same date again, never a later one', async () => {
  answer = each; calls.length = 0; await executeOrderProvisioning(pkg(), both); await executeOrderProvisioning(pkg(), both);
  assert.equal(new Set(calls.map((c) => c.body.access_expires_at)).size, 1);
});
test('the activation link carries the same end date', async () => {
  answer = ok; const r = await executeOrderProvisioning(order({ readerAccess: 'one_year' }), opts);
  const token = decodeURIComponent(r.order.items[0].claimUrl.split('token=')[1]);
  assert.equal(JSON.parse(Buffer.from(token.split('.')[0], 'base64url')).access_expires_at, '2027-12-26T10:00:00.000Z');
});

test('with the switch off, no end date reaches the Reader and delivery still succeeds', async () => {
  delete process.env.READER_END_DATES_ENABLED; answer = ok;
  const r = await executeOrderProvisioning(order({ readerAccess: 'one_year' }), opts);
  process.env.READER_END_DATES_ENABLED = 'true';
  assert.equal(r.allSucceeded, true); assert.equal('access_expires_at' in sent.body, false);
});

test('the Course grant says whether the order includes the Reader: true for a Package, false for the Course alone', async () => {
  answer = each; calls.length = 0; await executeOrderProvisioning(pkg(), both);
  const lms = () => calls.find((c) => c.url.includes('/api/bundles/enroll'));
  assert.equal(lms().body.includes_reader, true);
  const course = pkg(); course.sku = 'SKU_LMS_SPOKEN_ARABIC'; course.items = [course.items[0]];
  calls.length = 0; const r = await executeOrderProvisioning(course, both);
  assert.equal(r.allSucceeded, true); assert.equal(calls.length, 1, 'Course only: the Reader is never contacted');
  assert.equal(lms().body.includes_reader, false);
});
