import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { handleAdminRetry, setOrderRepositoryForTesting } from '../src/api/orders.ts';

const TOKEN = 'admin-token-for-tests-0123456789abcdef';

function failedPaidOrder() {
  return {
    id: 'ord-admin-1', orderNumber: 'PRGN-20261126-ABCDEF', customerEmail: 'buyer@example.com', customerName: 'Buyer',
    sku: 'SKU_BOOK_KHALIJI_STORIES', amountInr: 499, currency: 'INR', status: 'failed', razorpayOrderId: 'order_x',
    razorpayPaymentId: 'pay_x', paymentVerifiedAt: new Date().toISOString(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    items: [{ id: 'i1', sku: 'SKU_BOOK_KHALIJI_STORIES', name: 'Reader', targetPlatform: 'BOOK_READER', unitPriceInr: 499, quantity: 1, provisioningStatus: 'failed', retryCount: 1, lastError: 'BUNDLE_HANDOFF_SECRET missing' }],
    metadata: {}
  };
}

function memoryRepo(initial) {
  const byId = new Map(initial.map(o => [o.id, o]));
  return {
    async get(id) { return byId.get(id) || null; },
    async findByOrderNumber(n) { return [...byId.values()].find(o => o.orderNumber === n) || null; },
    async save(o) { byId.set(o.id, o); return o; },
    async findByRazorpayOrderId() { return null; }, async transitionStatusAtomic() { return { success: false }; }, async clearForTesting() {}
  };
}

describe('Admin retry endpoint', () => {
  test('rejects missing, wrong or short tokens', async () => {
    const prev = process.env.ADMIN_API_TOKEN;
    try {
      delete process.env.ADMIN_API_TOKEN;
      assert.equal((await handleAdminRetry(`Bearer ${TOKEN}`, {})).status, 401);
      process.env.ADMIN_API_TOKEN = 'short';
      assert.equal((await handleAdminRetry('Bearer short', {})).status, 401);
      process.env.ADMIN_API_TOKEN = TOKEN;
      assert.equal((await handleAdminRetry('Bearer wrong-token-wrong-token-wrong-token', {})).status, 401);
      assert.equal((await handleAdminRetry(null, {})).status, 401);
    } finally {
      if (prev === undefined) delete process.env.ADMIN_API_TOKEN; else process.env.ADMIN_API_TOKEN = prev;
    }
  });

  test('a fully failed PAID order is re-fulfilled without a new charge', async () => {
    const prev = process.env.ADMIN_API_TOKEN;
    process.env.ADMIN_API_TOKEN = TOKEN;
    const repo = memoryRepo([failedPaidOrder()]);
    setOrderRepositoryForTesting(repo);
    try {
      const r = await handleAdminRetry(`Bearer ${TOKEN}`, { orderNumber: 'PRGN-20261126-ABCDEF' });
      assert.equal(r.status, 200);
      assert.equal(r.body.action, 'retried');
      assert.equal(r.body.status, 'fulfilled');
      const saved = await repo.get('ord-admin-1');
      assert.equal(saved.razorpayPaymentId, 'pay_x', 'same payment; no new charge');
      assert.equal(saved.items[0].provisioningStatus, 'granted');
    } finally {
      setOrderRepositoryForTesting(null);
      if (prev === undefined) delete process.env.ADMIN_API_TOKEN; else process.env.ADMIN_API_TOKEN = prev;
    }
  });

  test('refuses to fulfil an order without payment evidence, and validates order numbers', async () => {
    const prev = process.env.ADMIN_API_TOKEN;
    process.env.ADMIN_API_TOKEN = TOKEN;
    const unpaid = { ...failedPaidOrder(), razorpayPaymentId: undefined, paymentVerifiedAt: undefined };
    setOrderRepositoryForTesting(memoryRepo([unpaid]));
    try {
      assert.equal((await handleAdminRetry(`Bearer ${TOKEN}`, { orderNumber: 'PRGN-20261126-ABCDEF' })).status, 409);
      assert.equal((await handleAdminRetry(`Bearer ${TOKEN}`, { orderNumber: "x' or 1=1" })).status, 400);
    } finally {
      setOrderRepositoryForTesting(null);
      if (prev === undefined) delete process.env.ADMIN_API_TOKEN; else process.env.ADMIN_API_TOKEN = prev;
    }
  });
});

test('support can recover a verified paid order after interruption before fulfillment', async t => {
  t.mock.method(Date,'now', () => new Date('2026-11-28T12:20:00Z').getTime());
  const previous = process.env.ADMIN_API_TOKEN;
  process.env.ADMIN_API_TOKEN = TOKEN;
  const order = {...failedPaidOrder(), status:'paid', updatedAt:'2026-11-28T12:00:00Z'};
  setOrderRepositoryForTesting(memoryRepo([order]));
  try {
    const r = await handleAdminRetry(`Bearer ${TOKEN}`, {orderNumber:order.orderNumber});
    assert.equal(r.body.status,'fulfilled');
  } finally {
    setOrderRepositoryForTesting(null);
    if (previous === undefined) delete process.env.ADMIN_API_TOKEN; else process.env.ADMIN_API_TOKEN=previous;
  }
});
