// World Arabic Language Day public offer: half price (whole rupees), OFF unless WALD_OFFER_ENABLED=true,
// only from 18 Dec to 31 Dec 2026, 07:30 IST, priced on the server, independent of the MES student offer.
import { test, describe, mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { handleCreateOrder } from '../src/api/orders.ts';
import { resolvePromotion, publicOfferStatus, PROMOTIONS, WALD_OFFER } from '../src/config/promotions.ts';
import { PRODUCT_CATALOG } from '../src/config/products.ts';
import { buildMetaPurchasePayload } from '../src/lib/conversions.ts';

const READER = 'SKU_BOOK_KHALIJI_STORIES', LMS = 'SKU_LMS_SPOKEN_ARABIC', BUNDLE = 'SKU_BUNDLE_ALL_IN_ONE';
const IN_WINDOW = new Date('2026-12-20T12:00:00+05:30');
const ON = { WALD_OFFER_ENABLED: 'true' };
let n = 0;
const email = () => `wald${++n}.${crypto.randomBytes(3).toString('hex')}@example.com`;
function gateway() {
  const calls = [];
  return { calls, fetchFn: async (url, opts) => { const body = JSON.parse(opts.body); calls.push(body);
    return { ok: true, status: 200, json: async () => ({ id: `order_w_${crypto.randomBytes(4).toString('hex')}`, entity: 'order', amount: body.amount, currency: body.currency, status: 'created' }) }; } };
}
async function withNow(date, fn) { mock.timers.enable({ apis: ['Date'], now: date }); try { return await fn(); } finally { mock.timers.reset(); } }

describe('WALD public offer', () => {
  let saved;
  beforeEach(() => { saved = process.env.WALD_OFFER_ENABLED; });
  afterEach(() => { if (saved === undefined) delete process.env.WALD_OFFER_ENABLED; else process.env.WALD_OFFER_ENABLED = saved; });

  test('regular catalogue prices are unchanged', () => {
    assert.equal(PRODUCT_CATALOG.BOOK_READER.priceInr, 499);
    assert.equal(PRODUCT_CATALOG.LMS_COURSE.priceInr, 1499);
    assert.equal(PRODUCT_CATALOG.ALL_IN_ONE_BUNDLE.priceInr, 1799);
  });

  test('OFF by default: env unset or anything but true refuses the code and reveals no prices', () => {
    for (const env of [{}, { WALD_OFFER_ENABLED: '' }, { WALD_OFFER_ENABLED: 'false' }, { WALD_OFFER_ENABLED: 'ture' }]) {
      assert.equal(resolvePromotion('WALD2026', READER, IN_WINDOW, env).ok, false);
      assert.deepEqual(publicOfferStatus('WALD2026', IN_WINDOW, env), { active: false });
    }
  });

  test('ON inside the window: half-price whole-rupee amounts for all three products', () => {
    const want = { [READER]: [499, 249.5], [LMS]: [1499, 749.5], [BUNDLE]: [1799, 999] };
    for (const [sku, [orig, pay]] of Object.entries(want)) {
      const r = resolvePromotion(' wald2026 ', sku, IN_WINDOW, ON);
      assert.equal(r.ok, true, r.error);
      assert.equal(r.originalPriceInr, orig);
      assert.equal(r.payableInr, pay);
    }
    const s = publicOfferStatus('WALD2026', IN_WINDOW, ON);
    assert.equal(s.active, true);
    assert.equal(s.prices[BUNDLE].payableInr, 999);
  });

  test('window: closed before 18 Dec 00:00 IST and after 31 Dec 07:30 IST (founder override)', () => {
    assert.equal(resolvePromotion('WALD2026', READER, new Date('2026-12-17T23:59:59+05:30'), ON).code, 'PROMO_NOT_STARTED');
    assert.equal(resolvePromotion('WALD2026', READER, new Date('2026-12-18T00:00:00+05:30'), ON).ok, true);
    assert.equal(resolvePromotion('WALD2026', READER, new Date('2026-12-31T07:29:59+05:30'), ON).ok, true);
    const late = resolvePromotion('WALD2026', READER, new Date('2026-12-31T07:30:00.001+05:30'), ON);
    assert.equal(late.code, 'PROMO_EXPIRED');
    assert.match(late.error, /year-end offer has ended/);
  });

  test('student offer is independent: unaffected by WALD switch, WALD code cannot unlock ₹130', () => {
    assert.equal(resolvePromotion('MESREADER130', READER, IN_WINDOW, {}).payableInr, 130);
    assert.equal(resolvePromotion('MESREADER130', READER, IN_WINDOW, { WALD_OFFER_ENABLED: 'false' }).payableInr, 130);
    assert.equal(PROMOTIONS.find((p) => p.code === 'MESREADER130').endsAt, '2026-12-31T07:30:00+05:30');
    assert.equal(resolvePromotion('MESREADER130', LMS, IN_WINDOW, {}).code, 'PROMO_WRONG_PRODUCT');
  });

  test('bundle order: Razorpay gets 99900 paise, both entitlements kept, ad attribution kept, offer tagged', async () => {
    process.env.WALD_OFFER_ENABLED = 'true';
    const gw = gateway();
    const res = await withNow(IN_WINDOW, () => handleCreateOrder({ sku: BUNDLE, promoCode: 'WALD2026', customerEmail: email(), customerName: 'Buyer',
      metadata: { attribution: { utm_source: 'facebook', utm_medium: 'paid_social', utm_campaign: 'wald_seasonal', consent: 'granted' } } },
      { razorpayKeyId: 'rzp_test_w', razorpayKeySecret: 'test_secret_wald_0123456789', fetchFn: gw.fetchFn }));
    assert.equal(res.success, true, res.error);
    assert.equal(res.order.amountInr, 999);
    assert.equal(gw.calls[0].amount, 99900);
    assert.equal(gw.calls[0].currency, 'INR');
    assert.equal(gw.calls[0].notes.promo_code, 'WALD2026');
    assert.deepEqual(res.order.items.map((i) => i.targetPlatform).sort(), ['BOOK_READER', 'LMS']);
    assert.equal(res.order.metadata.attribution.utm_source, 'facebook');
    assert.equal(res.order.metadata.attribution.utm_campaign, 'wald_seasonal');
    assert.equal(res.order.metadata.promotion.campaign, 'WALD_XMAS_2026');
    const capi = buildMetaPurchasePayload(res.order);
    assert.equal(capi.data[0].custom_data.value, 999);
    assert.equal(capi.data[0].custom_data.currency, 'INR');
  });

  test('Reader-only scope: WALD_OFFER_SKUS limits prices and orders to the Reader', () => {
    const env = { WALD_OFFER_ENABLED: 'true', WALD_OFFER_SKUS: 'SKU_BOOK_KHALIJI_STORIES' };
    assert.equal(resolvePromotion('WALD2026', READER, IN_WINDOW, env).payableInr, 249.5);
    assert.equal(resolvePromotion('WALD2026', LMS, IN_WINDOW, env).ok, false);
    assert.equal(resolvePromotion('WALD2026', BUNDLE, IN_WINDOW, env).ok, false);
    assert.deepEqual(Object.keys(publicOfferStatus('WALD2026', IN_WINDOW, env).prices), [READER]);
    assert.equal(resolvePromotion('MESREADER130', READER, IN_WINDOW, env).payableInr, 130);
  });

  test('a customer may buy at the offer price more than once (gifts) — no once-per-customer lock', () => {
    assert.ok(PROMOTIONS.filter((p) => p.code === 'WALD2026').every((p) => p.oncePerCustomer === false));
  });

  test('disabled offer: order with the code is refused, never charged at another price', async () => {
    delete process.env.WALD_OFFER_ENABLED;
    const gw = gateway();
    const res = await withNow(IN_WINDOW, () => handleCreateOrder({ sku: READER, promoCode: 'WALD2026', customerEmail: email(), customerName: 'B' },
      { razorpayKeyId: 'rzp_test_w', razorpayKeySecret: 'test_secret_wald_0123456789', fetchFn: gw.fetchFn }));
    assert.equal(res.success, false);
    assert.equal(res.code, 'PROMO_DISABLED');
    assert.equal(gw.calls.length, 0);
  });

  test('homepage applies the offer only from the server response and sends the code to order/create', () => {
    const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
    assert.match(html, /fetch\('\/api\/offer\?offer=WALD2026'/);
    assert.match(html, /promoCodeFor\(activeProduct\.sku\) \? \{ promoCode: promoCodeFor\(activeProduct\.sku\) \}/); // only for SKUs the offer priced
    assert.doesNotMatch(html, /₹249|₹749|₹998|₹999/); // no hard-coded offer prices in the page
    assert.equal(WALD_OFFER.payablePaise[BUNDLE], 99900);
  });
});
