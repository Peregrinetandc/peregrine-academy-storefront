// STOREFRONT_UNAVAILABLE_SKUS: refuses NEW checkouts for listed products (e.g. Course/Bundle while the LMS is down),
// reports them on /api/storefront/status, hides their offer prices, and never touches other products or the student offer.
import { test, describe, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { handleCreateOrder, storefrontStatus } from '../src/api/orders.ts';
import { publicOfferStatus, resolvePromotion } from '../src/config/promotions.ts';
import { unavailableSkus } from '../src/lib/environment.ts';

const READER = 'SKU_BOOK_KHALIJI_STORIES', LMS = 'SKU_LMS_SPOKEN_ARABIC', BUNDLE = 'SKU_BUNDLE_ALL_IN_ONE';
const IN_WINDOW = new Date('2026-12-20T12:00:00+05:30');
const cfg = (calls) => ({ razorpayKeyId: 'rzp_test_a', razorpayKeySecret: 'test_secret_avail_0123456789', fetchFn: async (u, o) => { const b = JSON.parse(o.body); calls.push(b); return { ok: true, status: 200, json: async () => ({ id: 'order_a_' + crypto.randomBytes(4).toString('hex'), entity: 'order', amount: b.amount, currency: b.currency, status: 'created' }) }; } });
const email = () => `avail.${crypto.randomBytes(4).toString('hex')}@example.com`;

describe('product availability switch', () => {
  let saved;
  beforeEach(() => { saved = process.env.STOREFRONT_UNAVAILABLE_SKUS; process.env.STOREFRONT_UNAVAILABLE_SKUS = `${LMS}, ${BUNDLE}`; });
  afterEach(() => { if (saved === undefined) delete process.env.STOREFRONT_UNAVAILABLE_SKUS; else process.env.STOREFRONT_UNAVAILABLE_SKUS = saved; });

  test('unset means everything is available', () => {
    assert.deepEqual(unavailableSkus({}), []);
    assert.deepEqual(unavailableSkus({ STOREFRONT_UNAVAILABLE_SKUS: ' ' }), []);
  });
  test('Course and Bundle orders are refused before any Razorpay call', async () => {
    for (const sku of [LMS, BUNDLE]) {
      const calls = [];
      const r = await handleCreateOrder({ sku, customerEmail: email(), customerName: 'A' }, cfg(calls));
      assert.equal(r.success, false); assert.equal(r.code, 'PRODUCT_UNAVAILABLE'); assert.equal(calls.length, 0);
      assert.match(r.error, /not been charged/);
    }
  });
  test('Reader still sells at regular price, and the student offer still gives ₹130', async () => {
    const calls = [];
    const r = await handleCreateOrder({ sku: READER, customerEmail: email(), customerName: 'A' }, cfg(calls));
    assert.equal(r.success, true, r.error); assert.equal(calls[0].amount, 49900);
    assert.equal(resolvePromotion('MESREADER130', READER, IN_WINDOW, process.env).payableInr, 130);
  });
  test('status endpoint lists unavailable products; offer status never advertises them', () => {
    assert.deepEqual(storefrontStatus().unavailableSkus, [LMS, BUNDLE]);
    const s = publicOfferStatus('WALD2026', IN_WINDOW, { WALD_OFFER_ENABLED: 'true', STOREFRONT_UNAVAILABLE_SKUS: `${LMS},${BUNDLE}` });
    assert.deepEqual(Object.keys(s.prices), [READER]);
  });
});
