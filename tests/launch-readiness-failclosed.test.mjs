import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { provisionLmsCourse } from '../src/lib/provisioning/lms-adapter.ts';
import { provisionBookReader } from '../src/lib/provisioning/book-adapter.ts';
import { canTransitionOrder } from '../src/lib/order-state-machine.ts';
import { sanitizeAttribution, resolveProvisioningOptions, handleCreateOrder } from '../src/api/orders.ts';
import { calculateOrderPrice, PRODUCT_CATALOG } from '../src/config/products.ts';

describe('Launch readiness: fulfilment fails closed', () => {
  test('LMS adapter never reports success when LMS_API_KEY is missing', async () => {
    const prev = process.env.LMS_API_KEY;
    delete process.env.LMS_API_KEY;
    try {
      const res = await provisionLmsCourse({ orderId: 'ord-1', customerEmail: 'a@example.com' }, { simulate: false });
      assert.equal(res.success, false);
      assert.match(res.error, /LMS_API_KEY is not configured/);
    } finally {
      if (prev !== undefined) process.env.LMS_API_KEY = prev;
    }
  });

  test('LMS adapter does not fall back to a Supabase service-role key', async () => {
    const prevKey = process.env.LMS_API_KEY;
    const prevRole = process.env.LMS_SERVICE_ROLE_KEY;
    delete process.env.LMS_API_KEY;
    process.env.LMS_SERVICE_ROLE_KEY = 'should-never-be-forwarded';
    const originalFetch = globalThis.fetch;
    let called = false;
    globalThis.fetch = async () => { called = true; return { ok: true, json: async () => ({}) }; };
    try {
      const res = await provisionLmsCourse({ orderId: 'ord-2', customerEmail: 'a@example.com' });
      assert.equal(res.success, false);
      assert.equal(called, false);
    } finally {
      globalThis.fetch = originalFetch;
      if (prevKey !== undefined) process.env.LMS_API_KEY = prevKey;
      if (prevRole === undefined) delete process.env.LMS_SERVICE_ROLE_KEY; else process.env.LMS_SERVICE_ROLE_KEY = prevRole;
    }
  });

  test('Reader adapter refuses to grant without a >=32-char shared secret', async () => {
    const prev = process.env.BUNDLE_HANDOFF_SECRET;
    delete process.env.BUNDLE_HANDOFF_SECRET;
    try {
      const res = await provisionBookReader({ orderId: 'ord-3', customerEmail: 'a@example.com' }, { simulate: false });
      assert.equal(res.success, false);
      assert.equal(res.claimToken, '');
      const short = await provisionBookReader({ orderId: 'ord-3', customerEmail: 'a@example.com' }, { handoffSecret: 'short' });
      assert.equal(short.success, false);
    } finally {
      if (prev !== undefined) process.env.BUNDLE_HANDOFF_SECRET = prev;
    }
  });

  test('Reader adapter calls the Reader grant API instead of simulating when not explicitly simulating', async () => {
    const originalFetch = globalThis.fetch;
    let calledUrl = '';
    globalThis.fetch = async (url) => { calledUrl = String(url); return { ok: false, status: 503, text: async () => 'down' }; };
    try {
      const res = await provisionBookReader(
        { orderId: 'ord-4', customerEmail: 'a@example.com' },
        { handoffSecret: 'x'.repeat(40) }
      );
      assert.equal(res.success, false);
      assert.match(calledUrl, /\/api\/bundle\?action=grant$/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('Production never simulates fulfilment even if the simulate flag is set', () => {
    const prev = { ...process.env };
    process.env.NODE_ENV = 'production';
    process.env.STOREFRONT_SIMULATE_FULFILLMENT = 'true';
    try {
      assert.equal(resolveProvisioningOptions().simulate, false);
    } finally {
      process.env = prev;
    }
  });

  test('A paid order whose fulfilment failed completely can be retried or refunded; unpaid cannot', () => {
    const paid = { status: 'failed', razorpayPaymentId: 'pay_1' };
    const unpaid = { status: 'failed' };
    assert.equal(canTransitionOrder(paid, 'provisioning'), true);
    assert.equal(canTransitionOrder(paid, 'refund_pending'), true);
    assert.equal(canTransitionOrder(paid, 'draft'), false);
    assert.equal(canTransitionOrder(unpaid, 'provisioning'), false);
  });
});

describe('Launch readiness: pricing and client-input hardening', () => {
  test('Approved catalogue prices and no unapproved compare-at discounts', () => {
    assert.equal(PRODUCT_CATALOG.BOOK_READER.priceInr, 499);
    assert.equal(PRODUCT_CATALOG.LMS_COURSE.priceInr, 1499);
    assert.equal(PRODUCT_CATALOG.ALL_IN_ONE_BUNDLE.priceInr, 1799);
    for (const p of Object.values(PRODUCT_CATALOG)) {
      assert.equal(p.compareAtPriceInr, undefined, `${p.sku} must not show a strike-through price`);
    }
    assert.equal(PRODUCT_CATALOG.LMS_COURSE.accessDurationMonths, 12);
    assert.equal(PRODUCT_CATALOG.BOOK_READER.accessDurationMonths, 12);
  });

  test('Client-supplied quantity cannot multiply the price', () => {
    const r = calculateOrderPrice([{ sku: 'SKU_BOOK_KHALIJI_STORIES', quantity: 50 }]);
    assert.equal(r.totalInr, 499);
  });

  test('Attribution sanitizer keeps only known marketing keys and truncates', () => {
    const out = sanitizeAttribution({
      utm_source: 'facebook', utm_campaign: 'x'.repeat(500), gclid: 'abc',
      allowPausedBundleForTesting: true, isPaused: true, evil: '<script>'
    });
    assert.deepEqual(Object.keys(out).sort(), ['gclid', 'utm_campaign', 'utm_source']);
    assert.equal(out.utm_campaign.length, 200);
    assert.deepEqual(sanitizeAttribution(null), {});
  });

  test('Client metadata cannot set internal order flags; attribution is stored', async () => {
    const res = await handleCreateOrder({
      sku: 'SKU_BOOK_KHALIJI_STORIES',
      customerEmail: 'attr@example.com',
      customerName: 'Attribution Test',
      metadata: { isPaused: true, allowPausedBundleForTesting: true },
      attribution: { utm_source: 'google', utm_medium: 'cpc' }
    });
    assert.equal(res.success, true);
    assert.equal(res.order.metadata.isPaused, undefined);
    assert.equal(res.order.metadata.allowPausedBundleForTesting, false);
    assert.equal(res.order.metadata.attribution.utm_source, 'google');
  });
});
