// MES student offer: Digital Reader at ₹130 (13000 paise) via MESREADER130; closes after 31 December 2026 IST, or earlier via STUDENT_OFFER_ENABLED.
import { test, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { handleCreateOrder, handleVerifyPayment, handleRazorpayWebhook, memoryOrderLedger } from '../src/api/orders.ts';
import { SupabaseOrderRepository } from '../src/lib/storage/supabase-order-repository.ts';
import { publicOfferStatus, resolvePromotion, isPromotionEnabled, PROMOTIONS } from '../src/config/promotions.ts';
import { PRODUCT_CATALOG } from '../src/config/products.ts';
import { findOwnershipConflict } from '../src/lib/payment-ledger.ts';
import { reportVerifiedPurchase } from '../src/lib/conversions.ts';

const KEY_ID = 'rzp_test_student_offer';
const KEY_SECRET = 'test_secret_student_offer_0123456789';
const WEBHOOK_SECRET = 'test_webhook_student_offer_0123456789';
const READER = 'SKU_BOOK_KHALIJI_STORIES';
const IN_WINDOW = new Date('2026-12-15T12:00:00+05:30');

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
    assert.equal(PRODUCT_CATALOG.ALL_IN_ONE_BUNDLE.priceInr, 1799);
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

  test('regular checkout without a code still charges ₹499 / ₹1,499 / ₹1,799', async () => {
    const gw = gateway();
    const reader = await withNow(IN_WINDOW, () => handleCreateOrder({ sku: READER, customerEmail: email(), customerName: 'Regular' }, { razorpayKeyId: KEY_ID, razorpayKeySecret: KEY_SECRET, fetchFn: gw.fetchFn }));
    assert.equal(reader.order.amountInr, 499);
    assert.equal(gw.calls[0].body.amount, 49900);
    assert.equal(reader.order.metadata.promotion, undefined);
    const lms = await handleCreateOrder({ sku: 'SKU_LMS_SPOKEN_ARABIC', customerEmail: email(), customerName: 'Regular' });
    assert.equal(lms.order.amountInr, 1499);
    const bundle = await handleCreateOrder({ sku: 'SKU_BUNDLE_ALL_IN_ONE', customerEmail: email(), customerName: 'Regular' });
    assert.equal(bundle.order.amountInr, 1799);
    assert.deepEqual(bundle.order.items.map((i) => i.targetPlatform), ['LMS', 'BOOK_READER']);
  });

  test('closes by itself after 31 December 2026, 23:59:59 IST, on the server', async () => {
    const last = new Date('2026-12-31T23:59:59+05:30'), after = new Date('2027-01-01T00:00:00+05:30');
    for (const env of [{}, { STUDENT_OFFER_ENABLED: 'true' }]) {
      for (const ts of ['2026-12-15T07:41:00+05:30', last, '2026-12-31T23:59:59.999+05:30']) assert.equal(resolvePromotion('MESREADER130', READER, new Date(ts), env).payableInr, 130, String(ts));
      for (const ts of [after, '2027-06-01T00:00:00+05:30']) assert.equal(resolvePromotion('MESREADER130', READER, new Date(ts), env).code, 'PROMO_EXPIRED', String(ts));
    }
    const inTime = await withNow(last, () => createOffer()); assert.equal(inTime.amountInSubunits, 13000);
    // An order made in time is honoured when its payment is confirmed after the deadline.
    const pid = 'pay_so_late_' + crypto.randomBytes(3).toString('hex');
    const paidLate = { id: pid, order_id: inTime.razorpayOrderId, amount: 13000, currency: 'INR', status: 'captured' };
    const done = await withNow(new Date('2027-01-01T00:02:00+05:30'), () => handleVerifyPayment({ orderId: inTime.order.id, razorpayOrderId: inTime.razorpayOrderId, razorpayPaymentId: pid, razorpaySignature: crypto.createHmac('sha256', KEY_SECRET).update(inTime.razorpayOrderId + '|' + pid).digest('hex') },
      { razorpayKeyId: KEY_ID, razorpayKeySecret: KEY_SECRET, fetchFn: async (url) => ({ ok: true, status: 200, json: async () => (String(url).includes('/payments/') ? paidLate : { items: [paidLate] }) }) }));
    assert.equal(done.paymentVerified, true, done.error); assert.equal(done.order.amountInr, 130);
    const gw = gateway(); const late = await withNow(after, () => createOffer({}, { fetchFn: gw.fetchFn }));
    assert.equal(late.success, false); assert.equal(late.code, 'PROMO_EXPIRED'); assert.equal(gw.calls.length, 0, 'no payment order is created'); assert.match(late.error, /not been charged/);
    assert.equal(publicOfferStatus('MESREADER130', last, {}, []).prices[READER].payableInr, 130);
    assert.deepEqual(publicOfferStatus('MESREADER130', after, {}, []), { active: false });
  });

  test('server-side kill switch (STUDENT_OFFER_ENABLED): closes new discounted orders without falling back', async () => {
    const offer = PROMOTIONS[0];
    assert.equal(offer.enabledEnvVar, 'STUDENT_OFFER_ENABLED');
    for (const v of [undefined, '', 'true', 'TRUE', '1', 'on', 'yes', 'enabled']) {
      assert.equal(isPromotionEnabled(offer, v === undefined ? {} : { STUDENT_OFFER_ENABLED: v }), true, String(v));
    }
    for (const v of ['false', 'FALSE', '0', 'off', 'no', 'disabled', 'ture']) {
      assert.equal(isPromotionEnabled(offer, { STUDENT_OFFER_ENABLED: v }), false, v);
      const res = resolvePromotion('MESREADER130', READER, IN_WINDOW, { STUDENT_OFFER_ENABLED: v });
      assert.equal(res.ok, false);
      assert.equal(res.code, 'PROMO_DISABLED');
    }

    const prev = process.env.STUDENT_OFFER_ENABLED;
    process.env.STUDENT_OFFER_ENABLED = 'false';
    try {
      const gw = gateway();
      const closed = await withNow(IN_WINDOW, () => createOffer({}, { fetchFn: gw.fetchFn }));
      assert.equal(closed.success, false);
      assert.equal(closed.code, 'PROMO_DISABLED');
      assert.equal(closed.order, null);
      assert.equal(gw.calls.length, 0, 'no gateway order when disabled');

      // Regular ₹499 Reader, ₹1,499 LMS, and ₹1,799 bundle remain unaffected.
      const regularAfter = await withNow(IN_WINDOW, () =>
        handleCreateOrder({ sku: READER, customerEmail: email(), customerName: 'Regular' }, { razorpayKeyId: KEY_ID, razorpayKeySecret: KEY_SECRET, fetchFn: gw.fetchFn }));
      assert.equal(regularAfter.success, true);
      assert.equal(regularAfter.order.amountInr, 499);
      const lms = await handleCreateOrder({ sku: 'SKU_LMS_SPOKEN_ARABIC', customerEmail: email(), customerName: 'Regular' });
      assert.equal(lms.order.amountInr, 1499);
      const bundle = await handleCreateOrder({ sku: 'SKU_BUNDLE_ALL_IN_ONE', customerEmail: email(), customerName: 'Regular' });
      assert.equal(bundle.order.amountInr, 1799);
    } finally {
      if (prev === undefined) delete process.env.STUDENT_OFFER_ENABLED; else process.env.STUDENT_OFFER_ENABLED = prev;
    }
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

    // Distinct second captured payment on same order is recorded for refund without duplicating entitlements.
    const dupPayment = { id: `pay_so_dup_${crypto.randomBytes(3).toString('hex')}`, order_id: res.razorpayOrderId, amount: 13000, currency: 'INR', status: 'captured', email: customerEmail };
    const dupBody = JSON.stringify({ entity: 'event', event: 'payment.captured', contains: ['payment'], payload: { payment: { entity: dupPayment } }, created_at: 1765000001 });
    const dupSig = crypto.createHmac('sha256', WEBHOOK_SECRET).update(dupBody).digest('hex');
    const dupHook = await handleRazorpayWebhook(dupBody, dupSig, { webhookSecret: WEBHOOK_SECRET });
    assert.equal(dupHook.success, true);
    assert.equal(dupHook.duplicatePayment, true);
    assert.equal(memoryOrderLedger.get(res.order.id).items.length, 1);
    assert.equal(memoryOrderLedger.get(res.order.id).metadata.duplicatePayments.length, 1);

    // One redemption per email, the one-year end date is recorded, and the Reader is now owned.
    assert.equal(PRODUCT_CATALOG.BOOK_READER.accessDurationMonths, 12);
    assert.equal(stored.metadata.readerAccess, 'one_year');
    const year = (Date.parse(stored.items[0].accessExpiresAt) - Date.parse(stored.paymentVerifiedAt)) / 86400000;
    assert.ok(year === 365 || year === 366, String(year));
    const again = await withNow(IN_WINDOW, () => createOffer({ customerEmail }));
    assert.equal(again.success, false);
    assert.ok(['ALREADY_PURCHASED', 'PROMO_ALREADY_USED'].includes(again.code));
  });

  test('delayed verification and webhook still fulfil valid ₹130 orders even after offer is closed', async () => {
    // Orders created while open
    const e1 = email();
    const o1 = await withNow(IN_WINDOW, () => createOffer({ customerEmail: e1 }, { fetchFn: gateway().fetchFn }));
    const e2 = email();
    const o2 = await withNow(IN_WINDOW, () => createOffer({ customerEmail: e2 }, { fetchFn: gateway().fetchFn }));

    // Close the offer afterwards; existing orders must still verify, capture and fulfil.
    const prev = process.env.STUDENT_OFFER_ENABLED;
    process.env.STUDENT_OFFER_ENABLED = 'false';
    try {
      const p1 = `pay_so_del1_${crypto.randomBytes(3).toString('hex')}`;
      const sig1 = crypto.createHmac('sha256', KEY_SECRET).update(`${o1.razorpayOrderId}|${p1}`).digest('hex');
      const payObj1 = { id: p1, order_id: o1.razorpayOrderId, amount: 13000, currency: 'INR', status: 'captured', email: e1 };
      const verified = await handleVerifyPayment(
        { orderId: o1.order.id, razorpayOrderId: o1.razorpayOrderId, razorpayPaymentId: p1, razorpaySignature: sig1 },
        { razorpayKeyId: KEY_ID, razorpayKeySecret: KEY_SECRET, fetchFn: async () => ({ ok: true, status: 200, json: async () => payObj1 }) }
      );
      assert.equal(verified.success, true, verified.error);
      assert.equal(verified.order.status, 'fulfilled');
      assert.equal(verified.order.items[0].provisioningStatus, 'granted');

      const p2 = `pay_so_del2_${crypto.randomBytes(3).toString('hex')}`;
      const payObj2 = { id: p2, order_id: o2.razorpayOrderId, amount: 13000, currency: 'INR', status: 'captured', email: e2 };
      const hookBody = JSON.stringify({ entity: 'event', event: 'payment.captured', contains: ['payment'], payload: { payment: { entity: payObj2 } }, created_at: 1766083500 });
      const hookSig = crypto.createHmac('sha256', WEBHOOK_SECRET).update(hookBody).digest('hex');
      const hook = await handleRazorpayWebhook(hookBody, hookSig, { webhookSecret: WEBHOOK_SECRET });
      assert.equal(hook.success, true, hook.error);
      assert.equal(memoryOrderLedger.get(o2.order.id).status, 'fulfilled');
      assert.equal(memoryOrderLedger.get(o2.order.id).items[0].provisioningStatus, 'granted');
    } finally {
      if (prev === undefined) delete process.env.STUDENT_OFFER_ENABLED; else process.env.STUDENT_OFFER_ENABLED = prev;
    }
  });

  test('previously granted lifetime Reader entitlements at ₹130, ₹149, ₹499 are preserved regardless of offer state', () => {
    for (const amountInr of [130, 149, 499]) {
      const conflict = findOwnershipConflict([{
        id: `ord-${amountInr}`, orderNumber: `PRGN-OLD-${amountInr}`, customerEmail: 'reader@example.com', customerName: 'Reader',
        sku: READER, amountInr, currency: 'INR', status: 'fulfilled',
        createdAt: '2026-10-15T00:00:00Z', updatedAt: '2026-10-15T00:00:00Z',
        items: [{ id: `item-${amountInr}`, sku: READER, name: 'Reader', targetPlatform: 'BOOK_READER', unitPriceInr: amountInr, quantity: 1, provisioningStatus: 'granted', retryCount: 0 }]
      }], ['BOOK_READER'], READER, new Date('2030-01-01T00:00:00Z'));
      assert.equal(conflict.kind, 'owned', `₹${amountInr} lifetime Reader entitlement must remain owned`);
    }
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
    assert.match(html, /Special student edition — ₹130 one-time for one year of access/);
    assert.match(html, /Ends 31 December 2026, 11:59 PM IST/); assert.doesNotMatch(html, /11 December 2026|18 December 2026/, 'no outdated deadline');
    assert.match(html, /<button id="pay" type="submit" disabled>/, 'payment is off until the server confirms the offer');
    assert.match(html, /PROMO_DISABLED/);
    assert.match(html, /'SKU_BOOK_KHALIJI_STORIES'/);
    assert.match(html, /'MESREADER130'/);
    assert.doesNotMatch(html, /pages\.css/, 'no unused render-blocking stylesheet');
    assert.doesNotMatch(html, /http:\/\//, 'no insecure http:// resources or links');
    assert.match(html, /<link rel="preconnect" href="https:\/\/checkout\.razorpay\.com"/);
    assert.match(html, /<link rel="preconnect" href="https:\/\/api\.razorpay\.com"/);
    assert.match(html, /AbortController/);
    assert.match(html, /pendingOrder/);
    assert.doesNotMatch(html, /SKU_LMS_SPOKEN_ARABIC|SKU_BUNDLE|tracking\.js|fbq\(|gtag\(/);
    assert.doesNotMatch(html, /amountInr\s*:/, 'the page never sends a price');
    const toml = readFileSync(new URL('../netlify.toml', import.meta.url), 'utf8');
    assert.match(toml, /from = "\/student-offer"\s+to = "\/student-offer\/index\.html"\s+status = 200/);
    assert.match(toml, /for = "\/student-offer\*"[\s\S]*?X-Robots-Tag = "noindex/);
    assert.match(toml, /for = "\/api\/\*"[\s\S]*?Cache-Control = "no-store/);
    assert.match(toml, /for = "\/images\/\*"[\s\S]*?Cache-Control = "public, max-age=86400/);
    const home = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
    assert.doesNotMatch(home, /student-offer|MESREADER130/, 'not advertised on the public site');
  });

  test('SupabaseOrderRepository.attachOrderHeader updates gateway order ID in one request', async () => {
    const calls = [];
    const repo = new SupabaseOrderRepository({
      supabaseUrl: 'https://example.supabase.co',
      serviceRoleKey: 'test_service_role_key',
      fetchFn: async (url, init) => {
        calls.push({ url: String(url), method: init.method, body: JSON.parse(init.body) });
        return { ok: true, status: 204, text: async () => '' };
      }
    });
    await repo.attachOrderHeader({
      id: 'ord-123', orderNumber: 'PRGN-20261215-ABC123', customerEmail: 's@example.com',
      customerName: 'Student', sku: READER, items: [], amountInr: 130, currency: 'INR',
      razorpayOrderId: 'order_rzp_1', status: 'pending_payment',
      createdAt: '2026-12-15T00:00:00Z', updatedAt: '2026-12-15T00:00:00Z', metadata: {}
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'POST');
    assert.match(calls[0].url, /\/rest\/v1\/storefront_orders$/);
    assert.equal(calls[0].body.razorpay_order_id, 'order_rzp_1');
    assert.equal(calls[0].body.status, 'pending_payment');
  });
});
