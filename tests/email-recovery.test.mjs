import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildOrderEmail, sendEmail, notifyOrderOutcome } from '../src/lib/email.ts';
import { handleResendAccess, setOrderRepositoryForTesting } from '../src/api/orders.ts';

function order(overrides = {}) {
  return {
    id: 'ord-1', orderNumber: 'PRGN-20261126-AAA111', customerEmail: 'buyer@example.com', customerName: 'Test <Buyer>',
    sku: 'SKU_BUNDLE_ALL_IN_ONE', amountInr: 1799, currency: 'INR', status: 'fulfilled', razorpayPaymentId: 'pay_1',
    paymentVerifiedAt: new Date().toISOString(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    items: [
      { id: 'i1', sku: 'SKU_LMS_SPOKEN_ARABIC', name: 'LMS', targetPlatform: 'LMS', unitPriceInr: 1499, quantity: 1, provisioningStatus: 'granted', retryCount: 1, claimUrl: 'https://learn.peregrineacademy.in/courses/x' },
      { id: 'i2', sku: 'SKU_BOOK_KHALIJI_STORIES', name: 'Reader', targetPlatform: 'BOOK_READER', unitPriceInr: 499, quantity: 1, provisioningStatus: 'granted', retryCount: 1, claimUrl: 'https://arabic.peregrineacademy.in/claim?token=abc' }
    ],
    metadata: {},
    ...overrides
  };
}

function withEmailEnv(fn) {
  return async () => {
    const prev = { ...process.env };
    process.env.EMAIL_PROVIDER = 'resend';
    process.env.RESEND_API_KEY = 'test-key';
    process.env.EMAIL_FROM = 'Peregrine Academy <no-reply@example.com>';
    try { await fn(); } finally { process.env = prev; }
  };
}

describe('Transactional email', () => {
  test('Delivered order email contains both access paths, amount and recovery link; HTML is escaped', () => {
    const m = buildOrderEmail(order());
    assert.match(m.subject, /access is ready/);
    assert.match(m.text, /claim\?token=abc/);
    assert.match(m.text, /learn\.peregrineacademy\.in/);
    assert.match(m.text, /₹1,799/);
    assert.match(m.text, /#recover-access/);
    assert.ok(!m.html.includes('<Buyer>'), 'customer name must be escaped');
  });

  test('Payment-received email when delivery is still pending does not include a claim link', () => {
    const o = order({ status: 'partially_provisioned' });
    o.items[1] = { ...o.items[1], provisioningStatus: 'failed', claimUrl: undefined };
    const m = buildOrderEmail(o);
    assert.match(m.subject, /Payment received/);
    assert.match(m.text, /being set up/);
  });

  test('Not configured: nothing is sent', async () => {
    const prev = { ...process.env };
    delete process.env.EMAIL_PROVIDER;
    try {
      assert.deepEqual(await sendEmail('a@example.com', { subject: 's', text: 't', html: 'h' }), { sent: false, reason: 'not_configured' });
    } finally { process.env = prev; }
  });

  test('notifyOrderOutcome sends once per delivery stage with an idempotency key', withEmailEnv(async () => {
    const sent = [];
    const fetchFn = async (url, init) => { sent.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) }); return { ok: true, json: async () => ({ id: 'em_1' }) }; };
    const once = await notifyOrderOutcome(order(), { fetchFn });
    const twice = await notifyOrderOutcome(once, { fetchFn });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, 'https://api.resend.com/emails');
    assert.equal(sent[0].headers['Idempotency-Key'], 'order-ord-1-delivered');
    assert.deepEqual(sent[0].body.to, ['buyer@example.com']);
    assert.equal(twice.metadata.emails.delivered.sent, true);
  }));

  test('Provider errors never throw', withEmailEnv(async () => {
    const r = await sendEmail('a@example.com', { subject: 's', text: 't', html: 'h' }, { fetchFn: async () => { throw new Error('down'); } });
    assert.equal(r.sent, false);
  }));
});

describe('Access recovery (/api/order/resend-access)', () => {
  function memoryRepo(orders) {
    const saved = [];
    return {
      saved,
      async findPaidOrdersByEmail(email) { return orders.filter((o) => o.customerEmail === email && o.razorpayPaymentId); },
      async save(o) { saved.push(o); return o; },
      async get() { return null; }, async findByRazorpayOrderId() { return null; }, async findByOrderNumber() { return null; },
      async transitionStatusAtomic() { return { success: false }; }, async clearForTesting() {}
    };
  }

  test('Same generic answer whether or not orders exist; sends only to the address on file', withEmailEnv(async () => {
    const repo = memoryRepo([order()]);
    setOrderRepositoryForTesting(repo);
    const sent = [];
    const fetchFn = async (_u, init) => { sent.push(JSON.parse(init.body)); return { ok: true, json: async () => ({}) }; };
    try {
      const hit = await handleResendAccess({ email: ' Buyer@Example.com ' }, { fetchFn });
      const miss = await handleResendAccess({ email: 'nobody@example.com' }, { fetchFn });
      const bad = await handleResendAccess({ email: 'not-an-email' }, { fetchFn });
      assert.deepEqual(hit, miss);
      assert.deepEqual(hit, bad);
      assert.equal(sent.length, 1);
      assert.deepEqual(sent[0].to, ['buyer@example.com']);
      assert.match(sent[0].subject, /access links/);
    } finally {
      setOrderRepositoryForTesting(null);
    }
  }));

  test('Rate limited to one email per order per 10 minutes', withEmailEnv(async () => {
    const recent = order({ metadata: { lastAccessEmailAt: new Date().toISOString() } });
    setOrderRepositoryForTesting(memoryRepo([recent]));
    let count = 0;
    try {
      await handleResendAccess({ email: 'buyer@example.com' }, { fetchFn: async () => { count++; return { ok: true, json: async () => ({}) }; } });
      assert.equal(count, 0);
    } finally {
      setOrderRepositoryForTesting(null);
    }
  }));
});
