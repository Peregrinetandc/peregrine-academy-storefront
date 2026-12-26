// Year-end offer: exact midnight switch, server-side application without a code, and the live LMS check before payment.
// Everything here is simulated: no Razorpay, LMS, database or customer is contacted.
import { test, describe, mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { handleCreateOrder, handleRetryUndelivered, setOrderRepositoryForTesting } from '../src/api/orders.ts';
import { LocalOrderRepository } from '../src/lib/storage/order-repository.ts';
import { automaticPublicOffer, publicOfferStatus, resolvePromotion } from '../src/config/promotions.ts';
import { confirmCourseSalesReady, courseSalesReady, liveUnavailability, liveUnavailableSkus, resetCourseCheckForTesting } from '../src/lib/provisioning/lms-health.ts';

const READER = 'SKU_BOOK_KHALIJI_STORIES', LMS = 'SKU_LMS_SPOKEN_ARABIC', BUNDLE = 'SKU_BUNDLE_ALL_IN_ONE';
const ON = { WALD_OFFER_ENABLED: 'true' };
const LAST_MS = new Date('2026-12-31T23:59:59.999+05:30'), NEW_YEAR = new Date('2027-01-01T00:00:00.000+05:30');
const PRICES = { [READER]: [249.5, 499], [LMS]: [749.5, 1499], [BUNDLE]: [999, 1998] };
const email = () => `ye.${crypto.randomBytes(5).toString('hex')}@example.com`;
async function at(date, fn) { mock.timers.enable({ apis: ['Date'], now: date }); try { return await fn(); } finally { mock.timers.reset(); } }
const UP = async (url) => url.endsWith('/api/bundles/enroll') ? { status: 400, text: async () => '{"error":"Missing or invalid order_id."}' } : { status: 200 };
function net(lms = UP) {
  const orders = [], lmsCalls = [];
  return { orders, lmsCalls, fetchFn: async (url, opts = {}) => {
    if (String(url).includes('learn.peregrineacademy.in')) { lmsCalls.push([String(url), opts.method, opts.body]); return lms(String(url)); }
    const b = JSON.parse(opts.body); orders.push(b);
    return { ok: true, status: 200, json: async () => ({ id: 'order_y_' + crypto.randomBytes(4).toString('hex'), entity: 'order', amount: b.amount, currency: b.currency, status: 'created' }) };
  } };
}
const KEYS = ['WALD_OFFER_ENABLED', 'WALD_OFFER_SKUS', 'STOREFRONT_UNAVAILABLE_SKUS', 'NODE_ENV', 'CONTEXT', 'LMS_API_KEY', 'BUNDLE_HANDOFF_SECRET', 'LMS_API_URL', 'READER_API_URL', 'PEREGRINE_ENVIRONMENT'];

describe('year-end offer', () => {
  let saved;
  beforeEach(() => { saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]])); KEYS.forEach((k) => delete process.env[k]); process.env.WALD_OFFER_ENABLED = 'true'; });
  afterEach(() => { for (const k of KEYS) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; setOrderRepositoryForTesting(null); });

  test('offer holds to the last millisecond of 31 Dec IST and ends at exactly 1 Jan 00:00 IST', () => {
    for (const [sku, [offer]] of Object.entries(PRICES)) {
      assert.equal(resolvePromotion('WALD2026', sku, LAST_MS, ON).payableInr, offer);
      assert.equal(resolvePromotion('WALD2026', sku, NEW_YEAR, ON).code, 'PROMO_EXPIRED');
      assert.equal(automaticPublicOffer(sku, NEW_YEAR, ON), null);
    }
    assert.equal(publicOfferStatus('WALD2026', LAST_MS, ON).active, true);
    assert.deepEqual(publicOfferStatus('WALD2026', NEW_YEAR, ON), { active: false });
  });

  test('a page that never loaded the offer is still charged the offer price, then the regular price after midnight', async () => {
    for (const [sku, [offer, regular]] of Object.entries(PRICES)) {
      for (const [when, want] of [[LAST_MS, offer], [NEW_YEAR, regular]]) {
        const n = net();
        const r = await at(when, () => handleCreateOrder({ sku, customerEmail: email(), customerName: 'B', amount: 1, priceInr: 1 }, { razorpayKeyId: 'rzp_test_y', razorpayKeySecret: 'test_secret_ye_0123456789', fetchFn: n.fetchFn }));
        assert.equal(r.success, true, r.error);
        assert.equal(n.orders[0].amount, want * 100);
        assert.equal(r.order.amountInr, want);
      }
    }
  });

  test('a stale page still sending the code after midnight is refused, never charged a surprise price', async () => {
    const n = net();
    const r = await at(NEW_YEAR, () => handleCreateOrder({ sku: READER, promoCode: 'WALD2026', customerEmail: email(), customerName: 'B' }, { razorpayKeyId: 'rzp_test_y', razorpayKeySecret: 'test_secret_ye_0123456789', fetchFn: n.fetchFn }));
    assert.equal(r.code, 'PROMO_EXPIRED');
    assert.equal(n.orders.length, 0);
  });

  test('switches are respected: offer off, or limited to the Reader', () => {
    assert.equal(automaticPublicOffer(READER, LAST_MS, {}), null);
    const scoped = { ...ON, WALD_OFFER_SKUS: READER };
    assert.equal(automaticPublicOffer(READER, LAST_MS, scoped).payableInr, 249.5);
    assert.equal(automaticPublicOffer(LMS, LAST_MS, scoped), null);
  });

  describe('live LMS check (production settings, simulated network)', () => {
    const run = (sku, n) => {
      Object.assign(process.env, { NODE_ENV: 'production', CONTEXT: 'production', LMS_API_KEY: 'k'.repeat(40), BUNDLE_HANDOFF_SECRET: 's'.repeat(40) });
      setOrderRepositoryForTesting(new LocalOrderRepository());
      return at(LAST_MS, () => handleCreateOrder({ sku, customerEmail: email(), customerName: 'B' }, { razorpayKeyId: 'rzp_live_y', razorpayKeySecret: 'live_secret_ye_0123456789', fetchFn: n.fetchFn }));
    };
    test('Course and Bundle are refused before any payment when the LMS is down', async () => {
      const down = [async () => ({ status: 522 }), async () => ({ status: 503 }), async () => ({ status: 404 }), async () => { throw new Error('timeout'); },
        async (u) => u.includes('enroll') ? { status: 401 } : { status: 200 }, // wrong key
        async (u) => u.includes('enroll') ? { status: 404 } : { status: 200 }, // LMS version without enrolment
        async (u) => u.includes('enroll') ? { status: 400, text: async () => '<html>Bad Request' } : { status: 200 }];
      for (const sku of [LMS, BUNDLE]) for (const lms of down) {
        const n = net(lms); const r = await run(sku, n);
        assert.equal(r.success, false); assert.equal(r.code, 'PRODUCT_UNAVAILABLE');
        assert.equal(n.orders.length, 0);
      }
    });
    test('Course and Bundle sell at the offer price when the LMS answers', async () => {
      for (const sku of [LMS, BUNDLE]) {
        const n = net(); const r = await run(sku, n);
        assert.equal(r.success, true, r.error); assert.equal(n.orders[0].amount, PRICES[sku][0] * 100);
      }
    });
    test('Reader sales never depend on the LMS', async () => {
      const n = net(async () => { throw new Error('down'); }); const r = await run(READER, n);
      assert.equal(r.success, true, r.error); assert.equal(n.lmsCalls.length, 0); assert.equal(n.orders[0].amount, 24950);
    });
    test('the check sends an empty enrolment only, and gives up quickly', async () => {
      const n = net();
      assert.deepEqual(await courseSalesReady('https://learn.peregrineacademy.in', 'k', n.fetchFn), { ready: true, reason: 'ok' });
      assert.deepEqual(n.lmsCalls.map((c) => c[2]), [undefined, '{}']);
      const slow = (u, o) => new Promise((_, no) => o.signal.addEventListener('abort', () => no(o.signal.reason)));
      const keep = setTimeout(() => {}, 2000);
      assert.equal((await courseSalesReady('https://learn.example', 'k', slow, 50)).reason, 'timeout'); clearTimeout(keep);
    });
    test('the live site closes Course and Package by itself while the LMS is down, and reopens them after', async () => {
      Object.assign(process.env, { NODE_ENV: 'production', CONTEXT: 'production', LMS_API_KEY: 'k'.repeat(40) });
      resetCourseCheckForTesting();
      assert.deepEqual(await liveUnavailableSkus(net(async () => ({ status: 522 })).fetchFn, 1), [LMS, BUNDLE]);
      assert.deepEqual(await liveUnavailableSkus(net().fetchFn, 1000), [LMS, BUNDLE]); // a closed answer is remembered for five seconds
      assert.deepEqual(await liveUnavailableSkus(net().fetchFn, 6_000), []);
      assert.deepEqual(Object.keys(publicOfferStatus('WALD2026', LAST_MS, ON, [LMS, BUNDLE]).prices), [READER]);
      resetCourseCheckForTesting();
    });
  });

  describe('status, offer and checkout give one answer', () => {
    const live = () => { Object.assign(process.env, { NODE_ENV: 'production', CONTEXT: 'production', LMS_API_KEY: 'k'.repeat(40) }); resetCourseCheckForTesting(); };
    const flaky = (failures, how) => { let page = 0; return net(async (u, o) => {
      if (!String(u).includes('/api/') && page++ < failures) return how(o);
      return String(u).includes('/api/') ? { status: 400, text: async () => 'Missing or invalid order_id.' } : { status: 200, text: async () => '' };
    }); };
    test('one slow, dropped or 5xx answer does not close Course or Package anywhere', async () => {
      for (const how of [() => { throw new Error('reset'); }, () => ({ status: 502, text: async () => '' })]) {
        live(); const n = flaky(1, how);
        assert.deepEqual(await liveUnavailability(n.fetchFn, 1), {});
        assert.equal(Object.keys(publicOfferStatus('WALD2026', LAST_MS, ON, await liveUnavailableSkus(n.fetchFn, 2)).prices).length, 3);
      }
      resetCourseCheckForTesting();
    });
    test('a real outage closes both, says why, and never closes the Reader', async () => {
      live(); const n = flaky(99, () => ({ status: 522, text: async () => '' }));
      assert.deepEqual(await liveUnavailability(n.fetchFn, 1), { [LMS]: 'course_platform', [BUNDLE]: 'course_platform' });
      resetCourseCheckForTesting();
    });
    test('a wrong key is not retried', async () => {
      let calls = 0; const r = await confirmCourseSalesReady('https://learn.example', 'k', async (u) => { calls++; return String(u).includes('/api/') ? { status: 401 } : { status: 200 }; });
      assert.deepEqual(r, { ready: false, reason: 'enrol_401' }); assert.equal(calls, 2);
    });
    test('a product closed by the owner stays closed whatever the course platform says', async () => {
      live(); process.env.STOREFRONT_UNAVAILABLE_SKUS = BUNDLE;
      try { assert.deepEqual(await liveUnavailability(net().fetchFn, 1), { [BUNDLE]: 'setting' }); }
      finally { delete process.env.STOREFRONT_UNAVAILABLE_SKUS; resetCourseCheckForTesting(); }
    });
    test('requests arriving together share one check', async () => {
      live(); const n = net(); await Promise.all(Array.from({ length: 20 }, () => liveUnavailability(n.fetchFn, 1)));
      assert.equal(n.lmsCalls.length, 2); resetCourseCheckForTesting();
    });
  });

  describe('paid but undelivered orders are retried', () => {
    const paid = (over = {}) => ({ id: crypto.randomUUID(), orderNumber: 'PRGN-20261224-' + crypto.randomBytes(3).toString('hex').toUpperCase(), customerEmail: email(), customerName: 'B', sku: BUNDLE, amountInr: 999, currency: 'INR',
      status: 'partially_provisioned', razorpayPaymentId: 'pay_' + crypto.randomBytes(5).toString('hex'), razorpayOrderId: 'order_' + crypto.randomBytes(5).toString('hex'), createdAt: new Date().toISOString(), paymentVerifiedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), metadata: {},
      items: [['LMS', 'failed'], ['BOOK_READER', 'granted']].map(([p, st]) => ({ id: crypto.randomUUID(), sku: p === 'LMS' ? LMS : READER, name: p, targetPlatform: p, unitPriceInr: 1, quantity: 1, provisioningStatus: st, claimToken: p === 'LMS' ? undefined : 'keep-me', retryCount: 1 })), ...over });
    const later = new Date(Date.now() + 20 * 60 * 1000);
    const run = async (orders, simulate = true) => {
      process.env.STOREFRONT_SIMULATE_FULFILLMENT = 'true';
      const repo = new LocalOrderRepository(); await repo.clearForTesting(); setOrderRepositoryForTesting(repo);
      for (const o of orders) await repo.save(o);
      const out = await handleRetryUndelivered({ now: later, config: { provisioningOptions: { simulate, handoffSecret: 's'.repeat(40) } } });
      return { out, repo };
    };
    test('the missing half of a package is delivered and the delivered half is untouched', async () => {
      const o = paid(); const { out, repo } = await run([o]);
      assert.deepEqual(out, { found: 1, delivered: 1, stillFailing: 0 });
      const after = await repo.get(o.id);
      assert.equal(after.status, 'fulfilled');
      assert.equal(after.items.find((i) => i.targetPlatform === 'BOOK_READER').claimToken, 'keep-me');
    });
    test('unpaid, refunded and very recent orders are never delivered by the retry', async () => {
      const { out } = await run([paid({ razorpayPaymentId: undefined }), paid({ metadata: { refundedPaise: 99900 } }), paid({ status: 'refunded' }), paid({ status: 'pending_payment' })]);
      assert.deepEqual(out, { found: 0, delivered: 0, stillFailing: 0 });
      const repo = new LocalOrderRepository(); await repo.clearForTesting(); setOrderRepositoryForTesting(repo); await repo.save(paid());
      assert.equal((await handleRetryUndelivered({ now: new Date() })).found, 0);
    });
  });
});
