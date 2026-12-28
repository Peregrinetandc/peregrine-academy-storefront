// Corrective release: sales switch, accidental repeat purchases, duplicate payments, refunds,
// reconciliation, recovery abuse limits and environment isolation.
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  handleCreateOrder, handleVerifyPayment, handleRazorpayWebhook, handleResendAccess, handleAdminReconcilePending,
  handleReconcilePendingOrders, reconcileOrderPayment, storefrontStatus, memoryOrderLedger, setOrderRepositoryForTesting
} from '../src/api/orders.ts';
import { orderRepository } from '../src/lib/storage/order-repository.ts';
import { applyRefund, findOwnershipConflict, recordDuplicatePayment } from '../src/lib/payment-ledger.ts';
import { checkEnvironmentIsolation, resolveServiceUrl, salesEnabled, deploymentTier } from '../src/lib/environment.ts';
import { provisionLmsCourse } from '../src/lib/provisioning/lms-adapter.ts';

const WEBHOOK_SECRET = 'corrective_webhook_secret_0123456789abcdef';
const ENV_KEYS = ['STOREFRONT_SALES_ENABLED', 'CONTEXT', 'NODE_ENV', 'NETLIFY', 'VERCEL', 'VERCEL_ENV', 'PEREGRINE_ENVIRONMENT',
  'SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'LMS_API_URL', 'LMS_API_KEY', 'READER_API_URL',
  'BUNDLE_HANDOFF_SECRET', 'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'ADMIN_API_TOKEN', 'PEREGRINE_PRODUCTION_DB_HOSTS',
  'EMAIL_PROVIDER', 'RESEND_API_KEY', 'EMAIL_FROM'];
let saved = {};
beforeEach(async () => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  setOrderRepositoryForTesting(null);
  await orderRepository.clearForTesting();
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  setOrderRepositoryForTesting(null);
});

const customer = (email, sku = 'SKU_BOOK_KHALIJI_STORIES') => ({ sku, customerEmail: email, customerName: 'Test Buyer' });
async function buyAndVerify(email, sku) {
  const created = await handleCreateOrder(customer(email, sku));
  assert.equal(created.success, true, created.error);
  const verified = await handleVerifyPayment(
    { orderId: created.order.id, razorpayOrderId: created.razorpayOrderId, razorpayPaymentId: `pay_${crypto.randomBytes(4).toString('hex')}`, razorpaySignature: 'test_valid_mock_signature' },
    { allowTestMockSignature: true, skipGatewayFetch: true }
  );
  return { created, verified };
}
function signedWebhook(body) {
  const raw = JSON.stringify(body);
  return [raw, crypto.createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex')];
}

describe('Sales switch (STOREFRONT_SALES_ENABLED)', () => {
  test('parsing: unset or true-like enables; false-like values and typos pause (fail closed)', () => {
    assert.equal(salesEnabled({}), true);
    for (const v of ['true', 'TRUE', '1', 'on', 'yes']) assert.equal(salesEnabled({ STOREFRONT_SALES_ENABLED: v }), true, v);
    for (const v of ['false', '0', 'off', 'no', 'paused', 'ture']) assert.equal(salesEnabled({ STOREFRONT_SALES_ENABLED: v }), false, v);
  });

  test('blocks new checkouts server-side with a friendly message; nothing is created', async () => {
    process.env.STOREFRONT_SALES_ENABLED = 'false';
    const before = memoryOrderLedger.size;
    const r = await handleCreateOrder(customer('paused@example.com'));
    assert.equal(r.success, false);
    assert.equal(r.code, 'SALES_PAUSED');
    assert.equal(r.salesPaused, true);
    assert.match(r.error, /paused/i);
    assert.equal(memoryOrderLedger.size, before);
    const st = storefrontStatus();
    assert.equal(st.salesEnabled, false);
    assert.equal(st.message, r.error);
  });

  test('payments already started still verify, webhooks fulfil, recovery and admin endpoints stay available', async () => {
    const a = await handleCreateOrder(customer('inflight-a@example.com'));
    const b = await handleCreateOrder(customer('inflight-b@example.com'));
    process.env.STOREFRONT_SALES_ENABLED = 'false';
    const v = await handleVerifyPayment(
      { orderId: a.order.id, razorpayOrderId: a.razorpayOrderId, razorpayPaymentId: 'pay_inflight_a', razorpaySignature: 'test_valid_mock_signature' },
      { allowTestMockSignature: true, skipGatewayFetch: true }
    );
    assert.equal(v.paymentVerified, true);
    assert.equal(v.fulfillmentStatus, 'fulfilled');
    const [raw, sig] = signedWebhook({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_inflight_b', order_id: b.razorpayOrderId, amount: 49900, currency: 'INR', status: 'captured' } } } });
    const w = await handleRazorpayWebhook(raw, sig, { webhookSecret: WEBHOOK_SECRET });
    assert.equal(w.success, true);
    assert.equal(memoryOrderLedger.get(b.order.id).status, 'fulfilled');
    const rec = await handleResendAccess({ email: 'inflight-a@example.com' });
    assert.equal(rec.code, 'RECOVERY_UNAVAILABLE', 'no email provider: never claim a send');
    assert.equal((await handleAdminReconcilePending(null)).status, 401, 'admin endpoint reachable, still protected');
  });
});

describe('Accidental repeat purchases', () => {
  const now = new Date('2026-11-27T00:00:00Z');
  const order = (over) => ({
    id: crypto.randomUUID(), orderNumber: 'PRGN-20261127-AAAAAA', customerEmail: 'x@example.com', customerName: 'X',
    sku: 'SKU_BOOK_KHALIJI_STORIES', amountInr: 499, currency: 'INR', status: 'fulfilled', razorpayPaymentId: 'pay_1',
    paymentVerifiedAt: '2026-11-01T00:00:00Z', createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z',
    items: [{ id: 'i', sku: 'SKU_BOOK_KHALIJI_STORIES', name: 'Reader', targetPlatform: 'BOOK_READER', unitPriceInr: 499, quantity: 1, provisioningStatus: 'granted', retryCount: 0 }],
    metadata: {}, ...over
  });
  const lmsOrder = (paidAt) => order({
    sku: 'SKU_LMS_SPOKEN_ARABIC', amountInr: 1499, paymentVerifiedAt: paidAt, createdAt: paidAt,
    items: [{ id: 'l', sku: 'SKU_LMS_SPOKEN_ARABIC', name: 'LMS', targetPlatform: 'LMS', unitPriceInr: 1499, quantity: 1, provisioningStatus: 'granted', retryCount: 0 }]
  });

  test('owned Reader (lifetime) and active LMS (one year) block an identical purchase', () => {
    assert.equal(findOwnershipConflict([order()], ['BOOK_READER'], 'SKU_BOOK_KHALIJI_STORIES', now).kind, 'owned');
    assert.equal(findOwnershipConflict([lmsOrder('2026-06-01T00:00:00Z')], ['LMS'], 'SKU_LMS_SPOKEN_ARABIC', now).kind, 'owned');
  });

  test('renewal after the LMS year, partial overlap and refunded orders are allowed', () => {
    assert.equal(findOwnershipConflict([lmsOrder('2025-10-01T00:00:00Z')], ['LMS'], 'SKU_LMS_SPOKEN_ARABIC', now).kind, 'none');
    assert.equal(findOwnershipConflict([order()], ['LMS', 'BOOK_READER', 'AIAS'], 'SKU_BUNDLE_ALL_IN_ONE', now).kind, 'none');
    assert.equal(findOwnershipConflict([order({ status: 'refunded' })], ['BOOK_READER'], 'SKU_BOOK_KHALIJI_STORIES', now).kind, 'none');
  });

  test('a paid-but-undelivered order for the same product prevents paying again', () => {
    const c = findOwnershipConflict([order({ status: 'failed' })], ['BOOK_READER'], 'SKU_BOOK_KHALIJI_STORIES', now);
    assert.equal(c.kind, 'delivery_pending');
    assert.match(c.message, /not been charged again/);
  });

  test('end to end: the second identical checkout is refused before any payment is created', async () => {
    const first = await buyAndVerify('repeat@example.com', 'SKU_BOOK_KHALIJI_STORIES');
    assert.equal(first.verified.fulfillmentStatus, 'fulfilled');
    const before = memoryOrderLedger.size;
    const second = await handleCreateOrder(customer('Repeat@Example.com ', 'SKU_BOOK_KHALIJI_STORIES'));
    assert.equal(second.success, false);
    assert.equal(second.code, 'ALREADY_PURCHASED');
    assert.equal(memoryOrderLedger.size, before, 'no order or payment was created');
    const other = await handleCreateOrder(customer('repeat@example.com', 'SKU_LMS_SPOKEN_ARABIC'));
    assert.equal(other.success, true, 'a different product is still purchasable');
  });
});

const foreignOrderGateway = { webhookSecret: WEBHOOK_SECRET, razorpayKeyId: 'fixture', razorpayKeySecret: 'fixture',
  fetchFn: async () => Response.json({receipt: 'unrelated-app'}) };
describe('Duplicate payments and refunds', () => {
  test('a duplicate captured payment is recorded once and never re-fulfils', () => {
    const o = { id: 'o', orderNumber: 'PRGN-1', razorpayPaymentId: 'pay_a', currency: 'INR', amountInr: 499, status: 'fulfilled', metadata: {} };
    const r1 = recordDuplicatePayment(o, { id: 'pay_b', amount: 49900, currency: 'INR' }, 'webhook');
    assert.equal(r1.isNew, true);
    assert.equal(r1.order.metadata.duplicatePayments[0].status, 'refund_required');
    assert.equal(recordDuplicatePayment(r1.order, { id: 'pay_b', amount: 49900, currency: 'INR' }, 'webhook').isNew, false);
    assert.equal(recordDuplicatePayment(r1.order, { id: 'pay_a', amount: 49900, currency: 'INR' }, 'webhook').isNew, false, 'the primary payment is never a duplicate');
    assert.equal(r1.order.status, 'fulfilled');
  });

  test('refund accounting: partial keeps status, full moves to refunded, duplicates and replays handled', () => {
    const o = {
      id: 'o', orderNumber: 'PRGN-2', razorpayPaymentId: 'pay_a', currency: 'INR', amountInr: 1499, status: 'fulfilled',
      metadata: { duplicatePayments: [{ paymentId: 'pay_dup', amountPaise: 149900, currency: 'INR', status: 'refund_required', refundedPaise: 0 }] }
    };
    const p1 = applyRefund(o, { id: 'rfnd_1', payment_id: 'pay_a', amount: 50000 });
    assert.equal(p1.order.status, 'fulfilled');
    assert.equal(p1.order.metadata.refundStatus, 'partially_refunded');
    assert.equal(applyRefund(p1.order, { id: 'rfnd_1', payment_id: 'pay_a', amount: 50000 }).isNew, false, 'replay ignored');
    const p2 = applyRefund(p1.order, { id: 'rfnd_2', payment_id: 'pay_a', amount: 99900 });
    assert.equal(p2.fullyRefunded, true);
    assert.equal(p2.order.status, 'refunded');
    assert.equal(p2.order.metadata.refundedPaise, 149900);
    const d = applyRefund(o, { id: 'rfnd_3', payment_id: 'pay_dup', amount: 149900 });
    assert.equal(d.target, 'duplicate');
    assert.equal(d.order.status, 'fulfilled', 'refunding a duplicate never touches the purchase');
    assert.equal(d.order.metadata.duplicatePayments[0].status, 'refunded');
  });

  test('a signed refund.processed webhook updates the order once; unknown payments are acknowledged', async () => {
    const { created } = await buyAndVerify('refund@example.com', 'SKU_BOOK_KHALIJI_STORIES');
    const paid = memoryOrderLedger.get(created.order.id);
    const [raw, sig] = signedWebhook({
      event: 'refund.processed',
      payload: {
        refund: { entity: { id: 'rfnd_full', payment_id: paid.razorpayPaymentId, amount: 49900, currency: 'INR', status: 'processed' } },
        payment: { entity: { id: paid.razorpayPaymentId, order_id: paid.razorpayOrderId } }
      }
    });
    const r = await handleRazorpayWebhook(raw, sig, { webhookSecret: WEBHOOK_SECRET });
    assert.equal(r.success, true);
    assert.equal(memoryOrderLedger.get(created.order.id).status, 'refunded');
    assert.equal((await handleRazorpayWebhook(raw, sig, { webhookSecret: WEBHOOK_SECRET })).isDuplicate, true);
    assert.equal(memoryOrderLedger.get(created.order.id).metadata.refunds.length, 1);
    const [raw2, sig2] = signedWebhook({
      event: 'refund.processed',
      payload: { refund: { entity: { id: 'rfnd_x', payment_id: 'pay_unknown', amount: 100 } }, payment: { entity: { id: 'pay_unknown', order_id: 'order_unknown' } } }
    });
    const u = await handleRazorpayWebhook(raw2, sig2, foreignOrderGateway);
    assert.equal(u.success, true);
    assert.equal(u.ignored, true);
  });

  test('payment.captured for an order this storefront never created is acknowledged, not retried forever', async () => {
    const [raw, sig] = signedWebhook({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_lms_direct', order_id: 'order_lms_direct', amount: 149900, currency: 'INR', status: 'captured' } } } });
    const r = await handleRazorpayWebhook(raw, sig, foreignOrderGateway);
    assert.equal(r.success, true);
    assert.equal(r.ignored, true);
  });
});

describe('Reconciliation when browser verification and webhook were both missed', () => {
  test('a captured payment found on the Razorpay order is fulfilled once; extra captures are recorded as duplicates', async () => {
    // A real (test-mode) Razorpay order id, as production creates; synthetic local ids are never reconciled.
    const gatewayCreate = async (url, init) => ({ ok: true, json: async () => ({ id: 'order_RECON0001', entity: 'order', amount: JSON.parse(init.body).amount, currency: 'INR', receipt: 'r', status: 'created' }) });
    const created = await handleCreateOrder(customer('lost-callback@example.com', 'SKU_LMS_SPOKEN_ARABIC'), { razorpayKeyId: 'rzp_test_reconcile', razorpayKeySecret: 'reconcile_secret', fetchFn: gatewayCreate });
    assert.equal(created.success, true, created.error);
    const rzpOrderId = created.razorpayOrderId;
    assert.equal(rzpOrderId, 'order_RECON0001');
    const payments = [
      { id: 'pay_first', order_id: rzpOrderId, amount: 149900, currency: 'INR', status: 'captured', fee: 3538, tax: 540, method: 'upi' },
      { id: 'pay_second', order_id: rzpOrderId, amount: 149900, currency: 'INR', status: 'captured' },
      { id: 'pay_failed', order_id: rzpOrderId, amount: 149900, currency: 'INR', status: 'failed' }
    ];
    const calls = [];
    const fetchFn = async (url) => { calls.push(String(url)); return { ok: true, json: async () => ({ items: payments }) }; };
    const config = { razorpayKeyId: 'rzp_test_reconcile', razorpayKeySecret: 'reconcile_secret', fetchFn };
    const r = await reconcileOrderPayment(created.order.id, config);
    assert.equal(r.reconciled, true);
    assert.equal(r.status, 'fulfilled');
    const stored = memoryOrderLedger.get(created.order.id);
    assert.equal(stored.razorpayPaymentId, 'pay_first');
    assert.equal(stored.metadata.duplicatePayments.length, 1);
    assert.equal(stored.metadata.duplicatePayments[0].paymentId, 'pay_second');
    assert.ok(calls.some((u) => u.endsWith(`/v1/orders/${rzpOrderId}/payments`)));
    const again = await reconcileOrderPayment(created.order.id, config);
    assert.equal(again.status, 'fulfilled', 'a second run changes nothing');
    assert.equal(memoryOrderLedger.get(created.order.id).metadata.duplicatePayments.length, 1);
  });

  test('the sweep only touches pending orders inside its time window and never charges', async () => {
    const created = await handleCreateOrder(customer('sweep@example.com', 'SKU_BOOK_KHALIJI_STORIES'));
    const fetchFn = async () => ({ ok: true, json: async () => ({ items: [] }) });
    const config = { razorpayKeyId: 'rzp_test_sweep', razorpayKeySecret: 'sweep_secret', fetchFn };
    const tooEarly = await handleReconcilePendingOrders({ now: new Date(), config });
    assert.equal(tooEarly.checked, 0, 'orders younger than 15 minutes are left to the browser and webhook');
    const later = await handleReconcilePendingOrders({ now: new Date(Date.now() + 20 * 60 * 1000), config });
    assert.equal(later.checked, 1);
    assert.equal(later.stillPending, 1, 'no captured payment: stays pending');
    assert.equal(memoryOrderLedger.get(created.order.id).status, 'pending_payment');
  });
});

describe('Access-recovery abuse limits', () => {
  test('at most one send per 10 minutes and five per day per email; refunded orders excluded', async () => {
    const sent = [];
    process.env.EMAIL_PROVIDER = 'resend'; process.env.RESEND_API_KEY = 're_test_only'; process.env.EMAIL_FROM = 'Test <no-reply@example.com>';
    const orders = [
      { id: 'r1', orderNumber: 'PRGN-20261127-000001', customerEmail: 'abuse@example.com', customerName: 'A', sku: 'SKU_BOOK_KHALIJI_STORIES', amountInr: 499, currency: 'INR', status: 'fulfilled', razorpayPaymentId: 'p1', createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z', items: [], metadata: {} },
      { id: 'r2', orderNumber: 'PRGN-20261127-000002', customerEmail: 'abuse@example.com', customerName: 'A', sku: 'SKU_LMS_SPOKEN_ARABIC', amountInr: 1499, currency: 'INR', status: 'refunded', razorpayPaymentId: 'p2', createdAt: '2026-11-02T00:00:00Z', updatedAt: '2026-11-02T00:00:00Z', items: [], metadata: {} }
    ];
    const byId = new Map(orders.map((o) => [o.id, o]));
    setOrderRepositoryForTesting({
      async findPaidOrdersByEmail() { return [...byId.values()]; },
      async save(o) { byId.set(o.id, o); return o; },
      async get(id) { return byId.get(id) || null; },
      async findByRazorpayOrderId() { return null; }, async findByOrderNumber() { return null; },
      async transitionStatusAtomic() { return { success: false }; }, async clearForTesting() {}
    });
    const fetchFn = async (_url, init) => { sent.push(JSON.parse(init.body).subject); return { ok: true, json: async () => ({ id: 'e' }) }; };
    const t0 = Date.parse('2026-11-27T00:00:00Z');
    const at = (min) => ({ fetchFn, now: new Date(t0 + min * 60000) });
    await handleResendAccess({ email: 'abuse@example.com' }, at(0));
    assert.equal(sent.length, 1, 'refunded order is not re-sent');
    await handleResendAccess({ email: 'abuse@example.com' }, at(5));
    assert.equal(sent.length, 1, 'within 10 minutes: nothing sent');
    for (const m of [11, 22, 33, 44, 55]) await handleResendAccess({ email: 'abuse@example.com' }, at(m));
    assert.equal(sent.length, 5, 'daily cap of five sends per email');
    await handleResendAccess({ email: 'abuse@example.com' }, at(24 * 60 + 1));
    assert.equal(sent.length, 6, 'cap resets after 24 hours');
  });
});

describe('Environment isolation (fail closed)', () => {
  test('tiers and service URLs: staging never reaches production services; production never reaches staging', () => {
    assert.equal(deploymentTier({ CONTEXT: 'production' }), 'production');
    assert.equal(deploymentTier({ CONTEXT: 'deploy-preview' }), 'staging');
    assert.equal(deploymentTier({}), 'local');
    assert.equal(resolveServiceUrl('lms', undefined, { CONTEXT: 'production' }).ok, true);
    assert.equal(resolveServiceUrl('lms', 'https://lms-staging.example.test', { CONTEXT: 'production' }).ok, false);
    assert.equal(resolveServiceUrl('lms', undefined, { CONTEXT: 'branch-deploy' }).ok, false, 'staging must be configured explicitly');
    assert.equal(resolveServiceUrl('lms', 'https://learn.peregrineacademy.in', { CONTEXT: 'branch-deploy' }).ok, false);
    assert.equal(resolveServiceUrl('reader', 'https://arabic.peregrineacademy.in', { CONTEXT: 'deploy-preview' }).ok, false);
    assert.equal(resolveServiceUrl('reader', 'https://reader-staging.example.test', { CONTEXT: 'deploy-preview' }).ok, true);
    assert.equal(resolveServiceUrl('lms', 'http://lms-staging.example.test', { CONTEXT: 'branch-deploy' }).ok, false, 'https only');
  });

  test('previews are production-connected unless declared staging with a non-production database', () => {
    assert.equal(checkEnvironmentIsolation({ CONTEXT: 'deploy-preview' }, 'https://staging.supabase.co').ok, false);
    assert.equal(checkEnvironmentIsolation({ CONTEXT: 'deploy-preview', PEREGRINE_ENVIRONMENT: 'staging' }, 'https://vcbtotnoanetsmiugvsg.supabase.co').ok, false, 'Reader production DB');
    assert.equal(checkEnvironmentIsolation({ CONTEXT: 'deploy-preview', PEREGRINE_ENVIRONMENT: 'staging' }, 'https://supabase.peregrinehub.com').ok, false, 'LMS production DB');
    assert.equal(checkEnvironmentIsolation({ CONTEXT: 'deploy-preview', PEREGRINE_ENVIRONMENT: 'staging', PEREGRINE_PRODUCTION_DB_HOSTS: 'abcdefghijabcdefghij.supabase.co' }, 'https://abcdefghijabcdefghij.supabase.co').ok, false, 'storefront production DB listed by the owner');
    assert.equal(checkEnvironmentIsolation({ CONTEXT: 'deploy-preview', PEREGRINE_ENVIRONMENT: 'staging' }, 'https://stagingstagingstagin.supabase.co').ok, true);
    assert.equal(checkEnvironmentIsolation({ CONTEXT: 'production', PEREGRINE_ENVIRONMENT: 'staging' }).ok, false, 'mis-scoped variable in production');
    assert.equal(checkEnvironmentIsolation({ CONTEXT: 'production' }).ok, true);
  });

  test('an undeclared preview refuses checkout before any payment or database access', async () => {
    process.env.CONTEXT = 'deploy-preview';
    process.env.RAZORPAY_KEY_ID = 'rzp_test_preview'; process.env.RAZORPAY_KEY_SECRET = 'preview_secret';
    const r = await handleCreateOrder(customer('preview@example.com'));
    assert.equal(r.success, false);
    assert.match(r.error, /not available in this environment/);
  });

  test('LMS adapter in staging refuses production or missing URLs without calling out, and tags calls as staging', async () => {
    const original = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, init) => { calls.push({ url: String(url), headers: init?.headers || {} }); return { ok: true, json: async () => ({ success:true, enrollment_id: 'e1' }), text: async () => '' }; };
    try {
      process.env.CONTEXT = 'branch-deploy';
      const params = { orderId: 'ord-stg-1', customerEmail: 'stg@example.com', customerName: 'S' };
      assert.equal((await provisionLmsCourse(params, { lmsApiKey: 'k'.repeat(40) })).success, false);
      assert.equal((await provisionLmsCourse(params, { lmsApiUrl: 'https://learn.peregrineacademy.in', lmsApiKey: 'k'.repeat(40) })).success, false);
      assert.equal(calls.length, 0, 'no call was attempted');
      const ok = await provisionLmsCourse(params, { lmsApiUrl: 'https://lms-staging.example.test', lmsApiKey: 'k'.repeat(40) });
      assert.equal(ok.success, true);
      assert.equal(calls[0].url, 'https://lms-staging.example.test/api/bundles/enroll');
      assert.equal(calls[0].headers['X-Peregrine-Environment'], 'staging');
      assert.ok(ok.courseUrl.startsWith('https://lms-staging.example.test/courses/'), 'customer link points at staging');
    } finally {
      globalThis.fetch = original;
    }
  });

  test('ad measurement IDs are written only into the live production build', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-build-'));
    try {
      fs.cpSync(new URL('../public', import.meta.url), path.join(dir, 'public'), { recursive: true });
      fs.copyFileSync(new URL('../build.js', import.meta.url), path.join(dir, 'build.js'));
      fs.cpSync(new URL('../scripts', import.meta.url), path.join(dir, 'scripts'), { recursive: true });
      const run = (context) => execFileSync(process.execPath, [path.join(dir, 'build.js')], { env: { ...process.env, JAN_2027_BUILD_TEST: 'true', CONTEXT: context, NEXT_PUBLIC_META_PIXEL_ID: '1234567890' }, encoding: 'utf8' });
      run('deploy-preview');
      assert.match(fs.readFileSync(path.join(dir, 'public', 'index.html'), 'utf8'), /<meta name="meta-pixel-id" content=""/);
      run('production');
      assert.match(fs.readFileSync(path.join(dir, 'public', 'index.html'), 'utf8'), /<meta name="meta-pixel-id" content="1234567890"/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
