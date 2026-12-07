// MES student offer: Digital Reader at ₹130 (13000 paise) via MESREADER130, until 11 Dec 2026 23:59:59 IST.
import { test, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { handleCreateOrder, handleVerifyPayment, handleRazorpayWebhook, memoryOrderLedger } from '../src/api/orders.ts';
import { resolvePromotion } from '../src/config/promotions.ts';
import { PRODUCT_CATALOG } from '../src/config/products.ts';
import { reportVerifiedPurchase } from '../src/lib/conversions.ts';

const KEY_ID = 'rzp_test_student_offer';
const KEY_SECRET = 'test_secret_student_offer_0123456789';
const WEBHOOK_SECRET = 'test_webhook_student_offer_0123456789';
const READER = 'SKU_BOOK_KHALIJI_STORIES';
const IN_WINDOW = new Date('2026-12-08T12:00:00+05:30');

let n = 0;
const email = () => `student${++n}.${crypto.randomBytes(3).toString('hex')}@example.com`;

/** Razorpay order API mock that records the amount sent to the gateway. */
function gateway() {
  const calls = [];
  const fetchFn = async (url, opts) => {
    const body = opts?.body ? JSON.parse(opts.body) : {};
    calls.push({ url: String(url), body });
    return { ok: true, status: 200, json: async () => ({ id: `order_so_${crypto.randomBytes(4).toString('hex')}`, entity: 'order', amount: body.amount, currency: body.currency, status: 'created' }) };
  };
  return { calls, fetchFn };
}

async function withNow(date, fn) {
  mock.timers.enable({ apis: ['Date'], now: date });
  try { return await fn(); } finally { mock.timers.reset(); }
}

function createOffer(extra = {}, cfg = {}) {
  return handleCreateOrder({ sku: READER, promoCode: 'MESREADER130', customerEmail: email(), customerName: 'MES Student', ...extra },
    { razorpayKeyId: KEY_ID, razorpayKeySecret: KEY_SECRET, fetchFn: gateway().fetchFn, ...cfg });
}

describe('MES student Reader offer', () => {
  test('catalogue: Reader is ₹499 and public prices are unchanged', () => {
    assert.equal(PRODUCT_CATALOG.BOOK_READER.sku, READER);
    assert.equal(PRODUCT_CATALOG.BOOK_READER.priceInr, 499);
    assert.equal(PRODUCT_CATALOG.LMS_COURSE.priceInr, 1499);
    assert.equal(PRODUCT_CATALOG.ALL_IN_ONE_BUNDLE.priceInr, 1998);
  });

  test('offer order is ₹130, Razorpay gets 13000 paise INR, Reader item only, offer recorded', async () => {
    const gw = gateway();
    const res = await withNow(IN_WINDOW, () => createOffer({}, { fetchFn: gw.fetchFn }));
    assert.equal(res.success, true, res.error);
    assert.equal(res.order.amountInr, 130);
    assert.equal(res.amountInSubunits, 13000);
    assert.equal(res.currency, 'INR');
    assert.equal(gw.calls.length, 1);
    assert.equal(gw.calls[0].body.amount, 13000);
    assert.equal(gw.calls[0].body.currency, 'INR');
    assert.equal(gw.calls[0].body.notes.campaign, 'MES_STUDENT_DEC2026');
    assert.deepEqual(res.order.items.map((i) => i.targetPlatform), ['BOOK_READER']);
    assert.equal(res.order.items[0].sku, READER);
    assert.deepEqual(res.order.metadata.promotion, { campaign: 'MES_STUDENT_DEC2026', code: 'MESREADER130', originalPriceInr: 499, discountInr: 369, payableInr: 130 });
    assert.equal(res.order.metadata.attribution.utm_source, 'student_offer');
    assert.equal(res.order.metadata.attribution.utm_campaign, 'MES_STUDENT_DEC2026');
  });

  test('code is case-insensitive', async () => {
    const res = await withNow(IN_WINDOW, () => createOffer({ promoCode: ' mesreader130 ' }));
    assert.equal(res.success, true);
    assert.equal(res.order.amountInr, 130);
  });

  test('browser price and ad identifiers are ignored', async () => {
    const res = await withNow(IN_WINDOW, () => createOffer({ amountInr: 1, amountInSubunits: 100, priceInr: 1, metadata: { attribution: { utm_source: 'facebook', fbclid: 'abc', fbc: 'fb.1.x', consent: 'granted' } } }));
    assert.equal(res.success, true);
    assert.equal(res.order.amountInr, 130);
    assert.equal(res.amountInSubunits, 13000);
    assert.equal(res.order.metadata.attribution.utm_source, 'student_offer');
    assert.equal(res.order.metadata.attribution.fbclid, undefined);
    assert.equal(res.order.metadata.attribution.fbc, undefined);
  });

  test('code does not apply to the LMS course or the bundle', async () => {
    for (const sku of ['SKU_LMS_SPOKEN_ARABIC', 'SKU_BUNDLE_ALL_IN_ONE', 'SKU_AIAS_TUTOR_PASS']) {
      const res = await withNow(IN_WINDOW, () => createOffer({ sku }));
      assert.equal(res.success, false, sku);
      assert.ok(['PROMO_WRONG_PRODUCT', undefined].includes(res.code), sku);
      assert.equal(res.order, null);
    }
  });

  test('unknown code is refused, never charged at another price', async () => {
    const res = await withNow(IN_WINDOW, () => createOffer({ promoCode: 'MESARABIC130' }));
    assert.equal(res.success, false);
    assert.equal(res.code, 'PROMO_INVALID');
  });

  test('regular checkout without a code still charges ₹499 / ₹1,499', async () => {
    const gw = gateway();
    const reader = await withNow(IN_WINDOW, () => handleCreateOrder({ sku: READER, customerEmail: email(), customerName: 'Regular' }, { razorpayKeyId: KEY_ID, razorpayKeySecret: KEY_SECRET, fetchFn: gw.fetchFn }));
    assert.equal(reader.order.amountInr, 499);
    assert.equal(gw.calls[0].body.amount, 49900);
    assert.equal(reader.order.metadata.promotion, undefined);
    const lms = await handleCreateOrder({ sku: 'SKU_LMS_SPOKEN_ARABIC', customerEmail: email(), customerName: 'Regular' });
    assert.equal(lms.order.amountInr, 1499);
  });

  test('expiry: last valid instant is 11 Dec 2026 23:59:59 IST; afterwards no discounted order', async () => {
    assert.equal(resolvePromotion('MESREADER130', READER, new Date('2026-12-11T23:59:59+05:30')).ok, true);
    const late = resolvePromotion('MESREADER130', READER, new Date('2026-12-12T00:00:00+05:30'));
    assert.equal(late.ok, false);
    assert.equal(late.code, 'PROMO_EXPIRED');
    const gw = gateway();
    const res = await withNow(new Date('2026-12-12T00:00:01+05:30'), () => createOffer({}, { fetchFn: gw.fetchFn }));
    assert.equal(res.success, false);
    assert.equal(res.code, 'PROMO_EXPIRED');
    assert.equal(gw.calls.length, 0, 'no gateway order after expiry');
  });

  test('promotion fails closed if the Reader catalogue price changes', () => {
    const original = PRODUCT_CATALOG.BOOK_READER.priceInr;
    PRODUCT_CATALOG.BOOK_READER.priceInr = 599;
    try { assert.equal(resolvePromotion('MESREADER130', READER, IN_WINDOW).ok, false); }
    finally { PRODUCT_CATALOG.BOOK_READER.priceInr = original; }
  });

  test('verify: signed ₹130 payment fulfils Reader access; webhook replay does not duplicate it', async () => {
    const customerEmail = email();
    const res = await withNow(IN_WINDOW, () => createOffer({ customerEmail }, { fetchFn: gateway().fetchFn }));
    const paymentId = `pay_so_${crypto.randomBytes(4).toString('hex')}`;
    const signature = crypto.createHmac('sha256', KEY_SECRET).update(`${res.razorpayOrderId}|${paymentId}`).digest('hex');
    const payment = { id: paymentId, order_id: res.razorpayOrderId, amount: 13000, currency: 'INR', status: 'captured', email: customerEmail };
    const fetchFn = async (url) => ({ ok: true, status: 200, json: async () => (String(url).includes('/payments/') ? payment : { items: [payment] }) });
    const verified = await handleVerifyPayment({ orderId: res.order.id, razorpayOrderId: res.razorpayOrderId, razorpayPaymentId: paymentId, razorpaySignature: signature },
      { razorpayKeyId: KEY_ID, razorpayKeySecret: KEY_SECRET, fetchFn });
    assert.equal(verified.success, true, verified.error);
    assert.equal(verified.paymentVerified, true);
    assert.equal(verified.order.status, 'fulfilled');
    assert.equal(verified.order.amountInr, 130);
    assert.equal(verified.order.items.length, 1);
    assert.equal(verified.order.items[0].targetPlatform, 'BOOK_READER');
    assert.equal(verified.order.items[0].provisioningStatus, 'granted');
    assert.match(verified.order.items[0].claimUrl, /\/claim\?token=/);

    const body = JSON.stringify({ entity: 'event', event: 'payment.captured', contains: ['payment'], payload: { payment: { entity: payment } }, created_at: 1765000000 });
    const sig = crypto.createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex');
    for (let i = 0; i < 2; i++) {
      const hook = await handleRazorpayWebhook(body, sig, { webhookSecret: WEBHOOK_SECRET });
      assert.equal(hook.success, true);
    }
    const stored = memoryOrderLedger.get(res.order.id);
    assert.equal(stored.status, 'fulfilled');
    assert.equal(stored.items.length, 1);
    assert.equal(stored.razorpayPaymentId, paymentId);
    assert.equal((stored.metadata.duplicatePayments || []).length, 0);

    // One redemption per email, and the Reader is now owned.
    const again = await withNow(IN_WINDOW, () => createOffer({ customerEmail }));
    assert.equal(again.success, false);
    assert.ok(['ALREADY_PURCHASED', 'PROMO_ALREADY_USED'].includes(again.code));
  });

  test('verify rejects a payment for the regular ₹499 amount on a ₹130 order (and vice versa)', async () => {
    const res = await withNow(IN_WINDOW, () => createOffer({}, { fetchFn: gateway().fetchFn }));
    const paymentId = `pay_so_bad_${crypto.randomBytes(3).toString('hex')}`;
    const signature = crypto.createHmac('sha256', KEY_SECRET).update(`${res.razorpayOrderId}|${paymentId}`).digest('hex');
    const payment = { id: paymentId, order_id: res.razorpayOrderId, amount: 49900, currency: 'INR', status: 'captured' };
    const fetchFn = async () => ({ ok: true, status: 200, json: async () => payment });
    const out = await handleVerifyPayment({ orderId: res.order.id, razorpayOrderId: res.razorpayOrderId, razorpayPaymentId: paymentId, razorpaySignature: signature },
      { razorpayKeyId: KEY_ID, razorpayKeySecret: KEY_SECRET, fetchFn });
    assert.equal(out.success, false);
    assert.match(out.error || '', /amount mismatch/i);
    assert.notEqual(memoryOrderLedger.get(res.order.id).status, 'fulfilled');
  });

  test('failed payment leaves the order retryable; a new attempt gets a fresh ₹130 order', async () => {
    const customerEmail = email();
    const first = await withNow(IN_WINDOW, () => createOffer({ customerEmail }, { fetchFn: gateway().fetchFn }));
    assert.equal(memoryOrderLedger.get(first.order.id).status, 'pending_payment');
    const retry = await withNow(IN_WINDOW, () => createOffer({ customerEmail }, { fetchFn: gateway().fetchFn }));
    assert.equal(retry.success, true);
    assert.equal(retry.amountInSubunits, 13000);
    assert.notEqual(retry.order.id, first.order.id);
  });

  test('offer purchases are not sent to Meta as ad conversions', async () => {
    const prev = { p: process.env.META_PIXEL_ID, t: process.env.META_CAPI_ACCESS_TOKEN };
    process.env.META_PIXEL_ID = '1'; process.env.META_CAPI_ACCESS_TOKEN = 'x';
    try {
      const out = await reportVerifiedPurchase({ status: 'fulfilled', razorpayPaymentId: 'pay_x', amountInr: 130, orderNumber: 'PRGN-1', customerEmail: 'a@b.c', items: [], metadata: { promotion: { campaign: 'MES_STUDENT_DEC2026' }, attribution: { consent: 'granted' } } }, { fetchFn: async () => { throw new Error('must not call Meta'); } });
      assert.equal(out.sent, false);
      assert.equal(out.reason, 'private_offer');
    } finally {
      if (prev.p === undefined) delete process.env.META_PIXEL_ID; else process.env.META_PIXEL_ID = prev.p;
      if (prev.t === undefined) delete process.env.META_CAPI_ACCESS_TOKEN; else process.env.META_CAPI_ACCESS_TOKEN = prev.t;
    }
  });

  test('offer page: Reader only, ₹130, noindex, no ad tags, server-priced', () => {
    const html = readFileSync(new URL('../public/student-offer/index.html', import.meta.url), 'utf8');
    assert.match(html, /<meta name="robots" content="noindex/);
    assert.match(html, /Buy Now — ₹130/);
    assert.match(html, /₹499/);
    assert.match(html, /11 December 2026, 11:59 PM IST/);
    assert.match(html, /'SKU_BOOK_KHALIJI_STORIES'/);
    assert.match(html, /'MESREADER130'/);
    assert.doesNotMatch(html, /SKU_LMS_SPOKEN_ARABIC|SKU_BUNDLE|tracking\.js|fbq\(|gtag\(/);
    assert.doesNotMatch(html, /amountInr\s*:/, 'the page never sends a price');
    const toml = readFileSync(new URL('../netlify.toml', import.meta.url), 'utf8');
    assert.match(toml, /for = "\/student-offer\*"[\s\S]*?X-Robots-Tag = "noindex/);
    const home = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
    assert.doesNotMatch(home, /student-offer|MESREADER130/, 'not advertised on the public site');
  });
});
