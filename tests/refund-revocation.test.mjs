import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { handleRazorpayWebhook, setOrderRepositoryForTesting } from '../src/api/orders.ts';
import { revokeRefundedOrder } from '../src/lib/provisioning/revocation.ts';

const original = { ...process.env };
afterEach(() => { process.env = { ...original }; setOrderRepositoryForTesting(null); });
const OPTIONS = { lmsApiKey: 'k'.repeat(40), handoffSecret: 'h'.repeat(40), lmsApiUrl: 'https://learn.peregrineacademy.in', readerApiUrl: 'https://arabic.peregrineacademy.in', simulate: false };
const bundle = (over = {}) => ({
  id: '11111111-2222-3333-4444-555555555555', orderNumber: 'PRGN-20261127-ABCDEF', customerEmail: 'buyer@example.test', customerName: 'Buyer',
  sku: 'SKU_BUNDLE_ALL_IN_ONE', amountInr: 1998, currency: 'INR', status: 'fulfilled', razorpayOrderId: 'order_1', razorpayPaymentId: 'pay_1', metadata: {},
  items: ['LMS', 'BOOK_READER'].map((targetPlatform, i) => ({ id: `item${i}`, sku: targetPlatform, name: targetPlatform, targetPlatform, unitPriceInr: 999, quantity: 1, provisioningStatus: 'granted', claimUrl: 'https://x', retryCount: 0 })),
  createdAt: '2026-11-27T00:00:00Z', updatedAt: '2026-11-27T00:00:00Z', ...over
});
function store(order) {
  const state = { order };
  setOrderRepositoryForTesting({
    findByRazorpayOrderId: async (id) => (state.order && id === state.order.razorpayOrderId ? structuredClone(state.order) : null),
    findByRazorpayPaymentId: async () => (state.order ? structuredClone(state.order) : null),
    save: async (o) => { state.order = structuredClone(o); return o; },
    get: async () => state.order
  });
  return state;
}
const signed = (body) => { const raw = JSON.stringify(body); return [raw, crypto.createHmac('sha256', 'wh').update(raw).digest('hex')]; };
const refund = (id, amount) => signed({ event: 'refund.processed', payload: { refund: { entity: { id, payment_id: 'pay_1', amount, currency: 'INR', status: 'processed' } }, payment: { entity: { id: 'pay_1', order_id: 'order_1' } } } });

test('full refund revokes both products with the identities used to grant them', async () => {
  const state = store(bundle());
  const calls = [];
  const fetchFn = async (url, init) => { calls.push({ url, headers: init.headers, body: JSON.parse(init.body) }); return new Response('{}', { status: 200 }); };
  const [raw, sig] = refund('rfnd_full', 199800);
  const r = await handleRazorpayWebhook(raw, sig, { webhookSecret: 'wh', provisioningOptions: OPTIONS, fetchFn });
  assert.equal(r.success, true, r.error);
  assert.deepEqual(calls.map((c) => new URL(c.url).pathname), ['/api/bundles/revoke', '/api/bundle']);
  assert.equal(calls[0].headers.Authorization, `Bearer ${OPTIONS.lmsApiKey}`);
  const reader = calls[1];
  const canonical = [reader.headers['x-bundle-timestamp'], 'revoke', state.order.id, state.order.id, 'buyer@example.test', 'khaliji-book'].join('\n');
  assert.equal(reader.headers['x-bundle-signature'], crypto.createHmac('sha256', OPTIONS.handoffSecret).update(canonical).digest('hex'));
  assert.deepEqual(state.order.items.map((i) => [i.provisioningStatus, i.claimUrl]), [['revoked', undefined], ['revoked', undefined]]);
});

test('partial refund keeps access', async () => {
  const state = store(bundle());
  let calls = 0;
  const [raw, sig] = refund('rfnd_part', 49900);
  await handleRazorpayWebhook(raw, sig, { webhookSecret: 'wh', provisioningOptions: OPTIONS, fetchFn: async () => { calls++; return new Response('{}'); } });
  assert.equal(calls, 0);
  assert.ok(state.order.items.every((i) => i.provisioningStatus === 'granted'));
});

test('a failed revocation asks for redelivery, which finishes only what is left', async () => {
  const state = store(bundle());
  let readerDown = true;
  const calls = [];
  const fetchFn = async (url) => { calls.push(new URL(url).pathname); return new Response('{}', { status: readerDown && url.includes('action=revoke') ? 503 : 200 }); };
  const [raw, sig] = refund('rfnd_full', 199800);
  const first = await handleRazorpayWebhook(raw, sig, { webhookSecret: 'wh', provisioningOptions: OPTIONS, fetchFn });
  assert.equal(first.success, false);
  assert.deepEqual(state.order.items.map((i) => i.provisioningStatus), ['revoked', 'granted']);
  readerDown = false; calls.length = 0;
  const second = await handleRazorpayWebhook(raw, sig, { webhookSecret: 'wh', provisioningOptions: OPTIONS, fetchFn });
  assert.equal(second.success, true, second.error);
  assert.deepEqual(calls, ['/api/bundle']);
  assert.equal(state.order.metadata.refunds.length, 1, 'refund recorded once');
});

test('missing configuration is a failure, never a silent success', async () => {
  const r = await revokeRefundedOrder(bundle(), { simulate: false, readerApiUrl: OPTIONS.readerApiUrl }, async () => new Response('{}'));
  assert.equal(r.failures.length, 2);
});

const capture = signed({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_9', order_id: 'order_9', amount: 199800, currency: 'INR', status: 'captured' } } } });
const gateway = (receipt, status = 200) => ({ webhookSecret: 'wh', razorpayKeyId: 'rzp_test_x', razorpayKeySecret: 's', fetchFn: async () => new Response(JSON.stringify({ receipt }), { status }) });

test('unrecorded storefront payment is not acknowledged; other apps\' payments are', async () => {
  store(null);
  assert.equal((await handleRazorpayWebhook(...capture, gateway('PRGN-20261127-AAAAAA'))).success, false);
  assert.equal((await handleRazorpayWebhook(...capture, gateway(undefined, 500))).success, false, 'cannot tell: retry');
  const foreign = await handleRazorpayWebhook(...capture, gateway('kh-abc'));
  assert.deepEqual([foreign.success, foreign.ignored], [true, true]);
});

test('the identity sent to the Reader is a uuid (its column type)', async () => {
  const { provisionBookReader } = await import('../src/lib/provisioning/book-adapter.ts');
  let sent;
  const real = globalThis.fetch;
  globalThis.fetch = async (_url, init) => { sent = JSON.parse(init.body); return Response.json({}); };
  try {
    await provisionBookReader({ orderId: crypto.randomUUID(), customerEmail: 'b@example.test', customerName: 'B' }, { readerApiUrl: OPTIONS.readerApiUrl, handoffSecret: OPTIONS.handoffSecret, simulate: false });
  } finally { globalThis.fetch = real; }
  assert.match(sent.lms_user_id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(sent.lms_user_id, sent.order_id);
});
