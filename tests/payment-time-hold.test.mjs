// One-year access is dated only from the verified payment. Without a valid payment time, delivery waits; nothing is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { needsPaymentTime, oneYearFromPayment, readerAccessExpiresAt } from '../src/config/products.ts';
import { executeOrderProvisioning } from '../src/lib/provisioning/orchestrator.ts';
import { findOwnershipConflict } from '../src/lib/payment-ledger.ts';
import { handleRetryUndelivered, setOrderRepositoryForTesting, storefrontStatus } from '../src/api/orders.ts';
import { LocalOrderRepository } from '../src/lib/storage/order-repository.ts';

const READER = 'SKU_BOOK_KHALIJI_STORIES', LMS = 'SKU_LMS_SPOKEN_ARABIC', BUNDLE = 'SKU_BUNDLE_ALL_IN_ONE';
const PLATFORMS = { [READER]: ['BOOK_READER'], [LMS]: ['LMS'], [BUNDLE]: ['LMS', 'BOOK_READER'] };
const CREATED = '2026-12-01T08:00:00.000Z', PAID = '2026-12-20T10:00:00.000Z', ENDS = '2027-12-20T10:00:00.000Z';
const order = (sku, over = {}) => ({ id: crypto.randomUUID(), orderNumber: 'PRGN-T-' + crypto.randomBytes(3).toString('hex'), customerEmail: 'hold@example.com', customerName: 'H', sku, amountInr: 1, currency: 'INR', status: 'paid',
  razorpayPaymentId: 'pay_' + crypto.randomBytes(5).toString('hex'), razorpayOrderId: 'order_' + crypto.randomBytes(5).toString('hex'), createdAt: CREATED, updatedAt: CREATED, paymentVerifiedAt: PAID,
  metadata: sku === LMS ? {} : { readerAccess: 'one_year' },
  items: PLATFORMS[sku].map((p) => ({ id: crypto.randomUUID(), sku: p === 'LMS' ? LMS : READER, name: p, targetPlatform: p, unitPriceInr: 1, quantity: 1, provisioningStatus: 'pending', retryCount: 0 })), ...over });

test('the end date is one year from the payment, never from the order time', () => {
  assert.equal(oneYearFromPayment(order(READER)), ENDS);
  for (const bad of [undefined, null, '', 'not a date', '2099-01-01T00:00:00Z']) {
    const o = order(READER, { paymentVerifiedAt: bad });
    assert.equal(oneYearFromPayment(o), undefined); assert.equal(readerAccessExpiresAt(o), undefined); assert.equal(needsPaymentTime(o), true);
  }
  for (const f of ['src/config/products.ts', 'src/lib/payment-ledger.ts', 'src/lib/provisioning/orchestrator.ts']) assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /paymentVerifiedAt \|\| \w+\.createdAt/, f);
});

test('both parts of the Package get exactly the same end date', async () => {
  const r = await executeOrderProvisioning(order(BUNDLE), { simulate: true });
  assert.equal(r.order.status, 'fulfilled'); assert.deepEqual(r.order.items.map((i) => i.accessExpiresAt), [ENDS, ENDS]);
});

test('a missing or invalid payment time holds every new product: nothing granted, order still recoverable', async () => {
  for (const sku of [READER, LMS, BUNDLE]) for (const bad of [undefined, 'garbage']) {
    const r = await executeOrderProvisioning(order(sku, { paymentVerifiedAt: bad }), { simulate: true });
    assert.equal(r.allSucceeded, false); assert.equal(r.provisionedCount, 0); assert.equal(r.order.status, 'failed');
    for (const i of r.order.items) { assert.equal(i.provisioningStatus, 'failed'); assert.match(i.lastError, /^HELD_NO_PAYMENT_TIME/); assert.equal(i.claimUrl, undefined); assert.equal(i.claimToken, undefined); assert.equal(i.accessExpiresAt, undefined); }
  }
});

test('the hourly retry keeps holding, then delivers with the right date once the payment time is recorded', async () => {
  process.env.STOREFRONT_SIMULATE_FULFILLMENT = 'true';
  const repo = new LocalOrderRepository(); await repo.clearForTesting(); setOrderRepositoryForTesting(repo);
  const o = order(BUNDLE, { status: 'failed', paymentVerifiedAt: undefined, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }); await repo.save(o);
  const run = () => handleRetryUndelivered({ now: new Date(Date.now() + 20 * 60 * 1000), config: { provisioningOptions: { simulate: true, handoffSecret: 's'.repeat(40) } } });
  assert.deepEqual(await run(), { found: 1, delivered: 0, stillFailing: 1 });
  const held = await repo.get(o.id); assert.equal(held.razorpayPaymentId, o.razorpayPaymentId);
  await repo.save({ ...held, paymentVerifiedAt: PAID });
  assert.deepEqual(await run(), { found: 1, delivered: 1, stillFailing: 0 });
  assert.deepEqual((await repo.get(o.id)).items.map((i) => i.accessExpiresAt), [ENDS, ENDS]);
  setOrderRepositoryForTesting(null);
});

test('earlier Reader orders without recorded terms are never held or dated', async () => {
  for (const metadata of [undefined, {}, { readerAccess: 'lifetime' }]) {
    const o = order(READER, { metadata, paymentVerifiedAt: undefined }); assert.equal(needsPaymentTime(o), false);
    const r = await executeOrderProvisioning(o, { simulate: true }); assert.equal(r.order.status, 'fulfilled'); assert.equal(r.order.items[0].accessExpiresAt, undefined);
  }
});

test('no recorded payment time: a delivered buyer is sent to support, not charged twice', () => {
  const o = order(LMS, { status: 'fulfilled', paymentVerifiedAt: undefined }); o.items[0].provisioningStatus = 'granted';
  assert.equal(findOwnershipConflict([o], ['LMS'], LMS).kind, 'owned');
});

test('status names the products that are open; a closed product is never in that list', () => {
  assert.deepEqual(storefrontStatus([LMS, BUNDLE]).availableSkus, [READER]); assert.deepEqual(storefrontStatus([READER, LMS, BUNDLE]).availableSkus, []);
  assert.deepEqual(storefrontStatus([]).availableSkus, [READER, LMS, BUNDLE]);
});
