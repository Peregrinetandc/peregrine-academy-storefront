import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { handleCreateOrder, setOrderRepositoryForTesting, CHECKOUT_UNAVAILABLE_MESSAGE } from '../src/api/orders.ts';
import { SupabaseOrderRepository } from '../src/lib/storage/supabase-order-repository.ts';

// Regression for PRGN-MWYGK4LR-8AAA: a paused database produced a live gateway order and "fetch failed".
const REQUEST = { sku: 'SKU_BOOK_KHALIJI_STORIES', customerEmail: 'outage@example.com', customerName: 'Outage Test' };

function harness({ failOn = () => false, gatewayFails = false } = {}) {
  const calls = [];
  const rows = new Map();
  const dbFetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    const table = url.includes('storefront_order_items') ? 'items' : 'orders';
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push(`db:${method}:${table}${body?.status ? `:${body.status}` : ''}`);
    if (failOn({ method, table, body, calls })) throw new TypeError('fetch failed');
    if (method === 'POST' && table === 'orders') rows.set(body.id, body);
    return new Response(JSON.stringify([]), { status: 200 });
  };
  const gatewayFetch = async () => {
    calls.push('gateway:create');
    if (gatewayFails) throw new TypeError('fetch failed');
    return new Response(JSON.stringify({ id: 'order_outage_test', status: 'created' }), { status: 200 });
  };
  setOrderRepositoryForTesting(new SupabaseOrderRepository({ supabaseUrl: 'https://db.example.test', serviceRoleKey: 'test-key', fetchFn: dbFetch }));
  const run = () => handleCreateOrder(REQUEST, { razorpayKeyId: 'rzp_test_outage', razorpayKeySecret: 'secret', fetchFn: gatewayFetch });
  return { calls, rows, run };
}

function assertSafeFailure(result) {
  assert.equal(result.success, false);
  assert.equal(result.code, 'CHECKOUT_UNAVAILABLE');
  assert.equal(result.error, CHECKOUT_UNAVAILABLE_MESSAGE);
  assert.equal(result.razorpayOrderId, '', 'browser must never receive a payable id');
}

describe('Checkout during database and gateway failures', () => {
  const originalEnv = { ...process.env };
  beforeEach(() => { process.env = { ...originalEnv }; });
  afterEach(() => { process.env = { ...originalEnv }; setOrderRepositoryForTesting(null); });

  test('database fully unreachable: no gateway order is created', async () => {
    const h = harness({ failOn: () => true });
    assertSafeFailure(await h.run());
    assert.ok(!h.calls.includes('gateway:create'));
  });

  test('database readable but not writable: no gateway order is created', async () => {
    const h = harness({ failOn: ({ method }) => method !== 'GET' });
    assertSafeFailure(await h.run());
    assert.ok(!h.calls.includes('gateway:create'));
  });

  test('line-item write fails: no gateway order is created', async () => {
    const h = harness({ failOn: ({ method, table }) => method === 'POST' && table === 'items' });
    assertSafeFailure(await h.run());
    assert.ok(!h.calls.includes('gateway:create'));
  });

  test('healthy path records a draft before the gateway call, then pending_payment', async () => {
    const h = harness();
    const result = await h.run();
    assert.equal(result.success, true);
    const draft = h.calls.indexOf('db:POST:orders:draft');
    const gateway = h.calls.indexOf('gateway:create');
    const pending = h.calls.indexOf('db:POST:orders:pending_payment');
    assert.ok(draft >= 0 && draft < gateway && gateway < pending, h.calls.join(' > '));
    assert.equal(h.rows.size, 1, 'both writes target the same order');
    assert.equal([...h.rows.values()][0].razorpay_order_id, 'order_outage_test');
  });

  test('gateway failure leaves only an unpayable draft', async () => {
    const h = harness({ gatewayFails: true });
    assertSafeFailure(await h.run());
    assert.deepEqual([...h.rows.values()].map((r) => [r.status, r.razorpay_order_id]), [['draft', null]]);
  });

  test('attaching the gateway id is retried once after a transient failure', async () => {
    let failed = false;
    const h = harness({ failOn: ({ body }) => { if (body?.status === 'pending_payment' && !failed) { failed = true; return true; } return false; } });
    assert.equal((await h.run()).success, true);
  });

  test('attaching the gateway id keeps failing: the id is withheld from the browser', async () => {
    const h = harness({ failOn: ({ body }) => body?.status === 'pending_payment' });
    assertSafeFailure(await h.run());
  });
});
