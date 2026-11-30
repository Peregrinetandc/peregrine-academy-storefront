import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { buildMetaPurchasePayload, purchaseEventId, reportVerifiedPurchase } from '../src/lib/conversions.ts';

const trackingJs = fs.readFileSync(new URL('../public/tracking.js', import.meta.url), 'utf8');
const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

function el() {
  return { style: {}, setAttribute() {}, remove() {}, querySelectorAll: () => [], set innerHTML(v) { this._html = v; } };
}

function sandbox({ search = '', metaIds = {}, consent = null, cookie = '_fbp=fb.1.123.456' } = {}) {
  const local = new Map(consent ? [['pa_measurement_consent_v1', consent]] : []);
  const session = new Map();
  const scripts = [];
  const body = { children: [], appendChild(c) { this.children.push(c); } };
  const document = {
    cookie, title: 'Peregrine',
    querySelector: (sel) => {
      const name = /name="([^"]+)"/.exec(sel)?.[1];
      return metaIds[name] !== undefined ? { content: metaIds[name] } : null;
    },
    createElement: () => el(),
    getElementsByTagName: () => [{ parentNode: { insertBefore: (s) => scripts.push(s.src) } }],
    getElementById: () => null,
    head: { appendChild: (s) => scripts.push(s.src) },
    body
  };
  const store = (m) => ({ getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) });
  const window = { location: { search, origin: 'https://www.peregrineacademy.in', pathname: '/', href: 'https://www.peregrineacademy.in/' + search } };
  const ctx = { window, document, localStorage: store(local), sessionStorage: store(session), URLSearchParams, JSON, Date, RegExp, Math, Number, String, decodeURIComponent, encodeURIComponent };
  window.document = document;
  vm.createContext(ctx);
  vm.runInContext(trackingJs, ctx);
  const calls = [];
  const record = () => {
    if (window.fbq) window.fbq = (...a) => calls.push(['fbq', ...a]);
    if (window.gtag) window.gtag = (...a) => calls.push(['gtag', ...a]);
    if (window.oaiq) window.oaiq = (...a) => calls.push(['oaiq', ...a]);
  };
  return { window, scripts, calls, record, body, session };
}

const ALL_IDS = { 'meta-pixel-id': '1234567890', 'google-analytics-id': 'G-TEST', 'google-ads-conversion-id': 'AW-1', 'google-ads-conversion-label': 'abc', 'openai-ads-pixel-id': 'oai_1' };
const ORDER = { orderNumber: 'PRGN-20261126-ABC123', sku: 'SKU_BOOK_KHALIJI_STORIES', amountInr: 499, items: [{ sku: 'SKU_BOOK_KHALIJI_STORIES', name: 'Reader', unitPriceInr: 499, quantity: 1 }] };

describe('Consent-gated measurement (public/tracking.js — authoritative tracker)', () => {
  test('No vendor tag loads and nothing is tracked before consent; banner is shown', () => {
    const sb = sandbox({ metaIds: ALL_IDS });
    assert.equal(sb.scripts.length, 0);
    assert.equal(sb.window.fbq, undefined);
    assert.equal(sb.body.children.length, 1, 'consent banner shown');
    sb.window.paTrack('purchase', null, ORDER);
    assert.equal(sb.calls.length, 0);
  });

  test('No banner and no tags when no vendor ID is configured', () => {
    const sb = sandbox({ metaIds: {} });
    assert.equal(sb.body.children.length, 0);
    assert.equal(sb.scripts.length, 0);
  });

  test('After consent, Purchase fires once per order on every platform with the order number as event id', () => {
    const sb = sandbox({ metaIds: ALL_IDS });
    sb.window.paSetMeasurementConsent(true);
    assert.ok(sb.scripts.some((s) => String(s).includes('fbevents.js')));
    sb.record();
    sb.window.paTrack('purchase', null, ORDER);
    sb.window.paTrack('purchase', null, ORDER);
    const fb = sb.calls.filter((c) => c[0] === 'fbq' && c[2] === 'Purchase');
    assert.equal(fb.length, 1);
    assert.equal(fb[0][4].eventID, purchaseEventId(ORDER), 'browser eventID must equal server CAPI event_id');
    assert.equal(fb[0][3].value, 499);
    assert.equal(fb[0][3].currency, 'INR');
    const ga = sb.calls.find((c) => c[0] === 'gtag' && c[2] === 'purchase');
    assert.equal(ga[3].transaction_id, ORDER.orderNumber);
    const ads = sb.calls.find((c) => c[0] === 'gtag' && c[2] === 'conversion');
    assert.equal(ads[3].send_to, 'AW-1/abc');
    const oai = sb.calls.find((c) => c[0] === 'oaiq' && c[2] === 'order_created');
    assert.equal(oai[4].event_id, ORDER.orderNumber);
    assert.equal(oai[3].amount, 49900);
  });

  test('UTM campaign is kept for our own reporting without consent; click IDs are not', () => {
    const sb = sandbox({ search: '?utm_source=facebook&utm_campaign=launch&fbclid=XYZ&gclid=G1', metaIds: ALL_IDS });
    const a = sb.window.paGetAttribution();
    assert.equal(a.utm_source, 'facebook');
    assert.equal(a.utm_campaign, 'launch');
    assert.equal(a.fbclid, undefined);
    assert.equal(a.gclid, undefined);
    assert.equal(a.fbp, undefined);
    assert.equal(a.consent, 'unset');
  });

  test('With consent, click IDs plus Meta fbp/fbc are captured for server-side matching', () => {
    const sb = sandbox({ search: '?utm_source=facebook&fbclid=XYZ', metaIds: ALL_IDS, consent: 'granted' });
    const a = sb.window.paGetAttribution();
    assert.equal(a.fbclid, 'XYZ');
    assert.match(a.fbc, /^fb\.1\.\d+\.XYZ$/);
    assert.equal(a.fbp, 'fb.1.123.456');
    assert.equal(a.consent, 'granted');
  });

  test('Checkout fires exactly one purchase call, inside the server-verified payment guard', () => {
    const calls = html.split("window.paTrack?.('purchase'").length - 1;
    assert.equal(calls, 1);
    const guard = html.indexOf('verifyData.paymentVerified === true && verifyData.order');
    const call = html.indexOf("window.paTrack?.('purchase'");
    assert.ok(guard > 0 && call > guard && call - guard < 200);
    assert.match(html, /attribution: window\.paGetAttribution/);
  });
});

describe('Server-side Meta Conversions API', () => {
  const paid = {
    id: 'o1', orderNumber: 'PRGN-1', customerEmail: ' Buyer@Example.com ', customerPhone: '+91 98765 43210',
    sku: 'SKU_LMS_SPOKEN_ARABIC', amountInr: 1499, currency: 'INR', status: 'paid', razorpayPaymentId: 'pay_1',
    paymentVerifiedAt: new Date().toISOString(), items: [], metadata: { attribution: { fbp: 'fb.1.1.1', consent: 'granted' } }
  };

  test('Payload hashes PII and uses the shared deduplication id', () => {
    const ev = buildMetaPurchasePayload(paid).data[0];
    assert.equal(ev.event_name, 'Purchase');
    assert.equal(ev.event_id, 'PRGN-1');
    assert.equal(ev.custom_data.value, 1499);
    assert.match(ev.user_data.em[0], /^[a-f0-9]{64}$/);
    const body = JSON.stringify(buildMetaPurchasePayload(paid));
    assert.ok(!body.includes('example.com'));
    assert.ok(!body.includes('98765'));
  });

  test('Not sent when unconfigured, unpaid, or consent declined; never throws', async () => {
    const prev = { ...process.env };
    try {
      // Server-side conversions run only in the live production context.
      process.env.CONTEXT = 'production';
      delete process.env.PEREGRINE_ENVIRONMENT;
      delete process.env.META_PIXEL_ID; delete process.env.NEXT_PUBLIC_META_PIXEL_ID; delete process.env.META_CAPI_ACCESS_TOKEN;
      assert.equal((await reportVerifiedPurchase(paid)).reason, 'not_configured');
      process.env.META_PIXEL_ID = '123'; process.env.META_CAPI_ACCESS_TOKEN = 'tok';
      let url = '';
      const fetchFn = async (u) => { url = String(u); return { ok: true }; };
      assert.equal((await reportVerifiedPurchase({ ...paid, status: 'pending_payment' }, { fetchFn })).reason, 'not_verified');
      assert.equal((await reportVerifiedPurchase({ ...paid, metadata: { attribution: { consent: 'denied' } } }, { fetchFn })).reason, 'consent_denied');
      assert.equal((await reportVerifiedPurchase(paid, { fetchFn })).sent, true);
      assert.match(url, /graph\.facebook\.com\/v25\.0\/123\/events/);
      assert.equal((await reportVerifiedPurchase(paid, { fetchFn: async () => { throw new Error('x'); } })).sent, false);
    } finally {
      process.env = prev;
    }
  });

  test('Consent must be explicitly granted: unset, declined and withdrawn send nothing', async () => {
    const prev = { ...process.env };
    try {
      process.env.CONTEXT = 'production';
      process.env.META_PIXEL_ID = '123'; process.env.META_CAPI_ACCESS_TOKEN = 'tok';
      let calls = 0;
      const fetchFn = async () => { calls++; return { ok: true }; };
      const withConsent = (consent) => ({ ...paid, metadata: { attribution: consent === undefined ? {} : { fbp: 'fb.1.1.1', consent } } });
      assert.equal((await reportVerifiedPurchase(withConsent(undefined), { fetchFn })).reason, 'consent_not_granted', 'no consent recorded');
      assert.equal((await reportVerifiedPurchase(withConsent('unset'), { fetchFn })).reason, 'consent_not_granted', 'banner ignored');
      assert.equal((await reportVerifiedPurchase(withConsent('denied'), { fetchFn })).reason, 'consent_denied');
      // Withdrawn: granted at checkout, denied at payment verification (the verify handler stores the latest value).
      const withdrawn = { ...paid, metadata: { attribution: { fbp: 'fb.1.1.1', consent: 'denied' }, consentAtVerification: 'denied' } };
      assert.equal((await reportVerifiedPurchase(withdrawn, { fetchFn })).sent, false);
      assert.equal(calls, 0, 'nothing reached Meta without explicit consent');
      assert.equal((await reportVerifiedPurchase(withConsent('granted'), { fetchFn })).sent, true);
      assert.equal(calls, 1);
    } finally {
      process.env = prev;
    }
  });

  test('Staging and local deployments send no conversions unless Meta Test Events are explicitly enabled', async () => {
    const prev = { ...process.env };
    try {
      process.env.META_PIXEL_ID = '123'; process.env.META_CAPI_ACCESS_TOKEN = 'tok';
      delete process.env.META_CAPI_TEST_EVENT_CODE;
      let body = '';
      const fetchFn = async (_u, init) => { body = String(init?.body || ''); return { ok: true }; };
      process.env.CONTEXT = 'branch-deploy';
      assert.equal((await reportVerifiedPurchase(paid, { fetchFn })).reason, 'not_production');
      delete process.env.CONTEXT; delete process.env.NODE_ENV;
      assert.equal((await reportVerifiedPurchase(paid, { fetchFn })).reason, 'not_production', 'local');
      process.env.CONTEXT = 'branch-deploy';
      process.env.META_CAPI_TEST_EVENT_CODE = 'TEST123';
      assert.equal((await reportVerifiedPurchase(paid, { fetchFn })).sent, true);
      assert.match(body, /"test_event_code":"TEST123"/, 'staging events are Meta Test Events only');
    } finally {
      process.env = prev;
    }
  });

  test('Browser and server purchase events share one deduplication id (the order number)', () => {
    const ev = buildMetaPurchasePayload(paid).data[0];
    assert.equal(ev.event_id, purchaseEventId(paid));
    assert.equal(purchaseEventId(paid), paid.orderNumber);
    const tracker = fs.readFileSync(new URL('../public/tracking.js', import.meta.url), 'utf8');
    assert.match(tracker, /fbq\('track', 'Purchase', pixelPayload, \{ eventID: transactionId \}\)/);
    assert.match(tracker, /const transactionId = order\?\.orderNumber/);
  });
});

describe('Owner acceptance-test purchases are excluded from advertising measurement', () => {
  test('Server: owner UAT orders (flag or PRGN-UAT- number) never reach Meta CAPI', async () => {
    const prev = { ...process.env };
    try {
      process.env.CONTEXT = 'production';
      delete process.env.PEREGRINE_ENVIRONMENT;
      process.env.META_PIXEL_ID = '123'; process.env.META_CAPI_ACCESS_TOKEN = 'tok';
      let calls = 0;
      const fetchFn = async () => { calls++; return { ok: true }; };
      const base = {
        orderNumber: 'PRGN-20261130-ABC123', status: 'fulfilled', razorpayPaymentId: 'pay_x', amountInr: 1998, currency: 'INR',
        sku: 'SKU_BUNDLE_ALL_IN_ONE', customerEmail: 'buyer@example.com', metadata: { attribution: { consent: 'granted' } }
      };
      assert.equal((await reportVerifiedPurchase({ ...base, orderNumber: 'PRGN-UAT-7D49B49C' }, { fetchFn })).reason, 'owner_uat');
      assert.equal((await reportVerifiedPurchase({ ...base, metadata: { ...base.metadata, ownerUat: true } }, { fetchFn })).reason, 'owner_uat');
      assert.equal(calls, 0, 'nothing sent for owner tests');
      assert.equal((await reportVerifiedPurchase(base, { fetchFn })).sent, true, 'a normal customer purchase is still reported');
      assert.equal(calls, 1);
    } finally {
      process.env = prev;
    }
  });

  test('Browser: no checkout or purchase events for owner tests; normal purchases unchanged', () => {
    const owner = sandbox({ metaIds: ALL_IDS, consent: 'granted' });
    owner.record();
    owner.window.paTrack('purchase', null, { ...ORDER, orderNumber: 'PRGN-UAT-7D49B49C' });
    assert.equal(owner.calls.filter((c) => c[0] === 'fbq').length, 0, 'PRGN-UAT order not tracked');

    owner.session.set('peregrineOwnerUat', 'code');
    owner.window.paTrack('begin_checkout', { sku: 'SKU_BUNDLE_ALL_IN_ONE', name: 'Bundle', priceInr: 1998 });
    owner.window.paTrack('purchase', null, ORDER);
    assert.equal(owner.calls.length, 0, 'owner tab sends nothing to any vendor');

    const buyer = sandbox({ metaIds: ALL_IDS, consent: 'granted' });
    buyer.record();
    buyer.window.paTrack('purchase', null, ORDER);
    const p = buyer.calls.find((c) => c[0] === 'fbq' && c[2] === 'Purchase');
    assert.ok(p, 'normal Purchase still sent');
    assert.equal(p[3].value, 499);
    assert.equal(p[3].currency, 'INR');
    assert.equal(p[4].eventID, ORDER.orderNumber, 'browser eventID = order number (dedup with CAPI)');
  });
});

test('ViewContent: never without a product, once per product per page load, with price and INR', () => {
  const sb = sandbox({ metaIds: ALL_IDS, consent: 'granted' });
  sb.record();
  sb.window.paTrack('view_item', null);
  const bundle = { sku: 'SKU_BUNDLE_ALL_IN_ONE', name: 'Complete Package', priceInr: 1998 };
  sb.window.paTrack('view_item', bundle);
  sb.window.paTrack('view_item', bundle);
  const views = sb.calls.filter((c) => c[0] === 'fbq' && c[2] === 'ViewContent');
  assert.equal(views.length, 1);
  assert.equal(views[0][3].value, 1998);
  assert.equal(views[0][3].currency, 'INR');
});
