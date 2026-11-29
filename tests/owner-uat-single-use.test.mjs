// Owner UAT code: atomic single-use redemption and idempotent order creation (P1, 29 Nov 2026).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { handleCreateOrder, setOrderRepositoryForTesting } from '../src/api/orders.ts';
import { SupabaseOrderRepository } from '../src/lib/storage/supabase-order-repository.ts';

const KEYS = [
  'STOREFRONT_SALES_ENABLED', 'OWNER_UAT_CODE_SHA256', 'OWNER_UAT_EMAIL', 'OWNER_UAT_EXPIRES',
  'PEREGRINE_ENVIRONMENT', 'CONTEXT', 'NODE_ENV', 'NETLIFY', 'VERCEL', 'VERCEL_ENV',
  'SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_SECRET_KEY',
  'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'NEXT_PUBLIC_RAZORPAY_KEY_ID'
];
const tick = () => new Promise((r) => setTimeout(r, Math.random() * 5));

/** In-memory repository whose atomic methods yield between steps, so interleavings really happen. */
function racyRepo() {
  const orders = new Map();
  let saves = 0;
  const repo = {
    orders,
    get saves() { return saves; },
    async findPaidOrdersByEmail(email) { await tick(); return [...orders.values()].filter((o) => o.customerEmail === email && (o.razorpayPaymentId || o.paymentVerifiedAt)); },
    async save(order) { await tick(); saves++; orders.set(order.id, structuredClone(order)); return order; },
    async get(id) { await tick(); const o = orders.get(id); return o ? structuredClone(o) : null; },
    async findByRazorpayOrderId(id) { return [...orders.values()].find((o) => o.razorpayOrderId === id) || null; },
    async findByOrderNumber(n) { return [...orders.values()].find((o) => o.orderNumber === n) || null; },
    async transitionStatusAtomic() { return { success: false }; },
    async insertIfAbsent(order) {
      await tick();
      const cur = orders.get(order.id); // check-and-set in one synchronous step = a primary-key insert
      if (cur) return { inserted: false, order: structuredClone(cur) };
      orders.set(order.id, structuredClone(order));
      return { inserted: true, order };
    },
    async attachGatewayOrderAtomic(id, rzp) {
      await tick();
      const cur = orders.get(id);
      if (!cur || cur.status !== 'draft' || cur.razorpayOrderId) return { success: false, order: cur ? structuredClone(cur) : null };
      const next = { ...cur, razorpayOrderId: rzp, status: 'pending_payment' };
      orders.set(id, next);
      return { success: true, order: structuredClone(next) };
    },
    async leaseStaleDraft(id, staleBefore) {
      await tick();
      const cur = orders.get(id); // check-and-set in one synchronous step = a conditional UPDATE
      const last = Date.parse(cur?.updatedAt || cur?.createdAt || '');
      if (!cur || cur.status !== 'draft' || cur.razorpayOrderId || !(last < Date.parse(staleBefore))) return null;
      const next = { ...cur, updatedAt: new Date().toISOString() };
      orders.set(id, next);
      return structuredClone(next);
    },
    async clearForTesting() { orders.clear(); }
  };
  return repo;
}

const code = 'owner-uat-single-use-test-code'.padEnd(48, 'q');
const email = 'owner@example.test';
const request = { sku: 'SKU_BUNDLE_ALL_IN_ONE', customerEmail: email, customerName: 'Owner UAT' };

async function withOwnerEnv(repo, fn, extra = {}) {
  const original = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, {
    STOREFRONT_SALES_ENABLED: 'false',
    OWNER_UAT_CODE_SHA256: createHash('sha256').update(code).digest('hex'),
    OWNER_UAT_EMAIL: email,
    OWNER_UAT_EXPIRES: new Date(Date.now() + 3600_000).toISOString(),
    PEREGRINE_ENVIRONMENT: 'local',
    ...extra
  });
  setOrderRepositoryForTesting(repo);
  const logs = [];
  const orig = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  for (const m of Object.keys(orig)) console[m] = (...a) => logs.push(a.map(String).join(' '));
  try { return await fn(logs); } finally {
    Object.assign(console, orig);
    setOrderRepositoryForTesting(null);
    for (const [k, v] of Object.entries(original)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

test('first redemption creates exactly one payable bundle order at ₹1,998', async () => {
  const repo = racyRepo();
  await withOwnerEnv(repo, async () => {
    const r = await handleCreateOrder(request, { ownerUatCode: code });
    assert.equal(r.success, true, r.error);
    assert.equal(r.amountInSubunits, 199800);
    assert.equal(r.order.status, 'pending_payment');
    assert.equal(r.order.metadata.ownerUat, true);
    assert.equal(repo.orders.size, 1);
  });
});

test('retry returns the same order and never mints a second payable order (Codex regression)', async () => {
  const repo = racyRepo();
  await withOwnerEnv(repo, async () => {
    const first = await handleCreateOrder(request, { ownerUatCode: code });
    const second = await handleCreateOrder(request, { ownerUatCode: code });
    assert.equal(repo.orders.size, 1, 'only one owner UAT order may exist');
    assert.equal(second.success, true);
    assert.equal(second.replayed, true);
    assert.equal(second.order.id, first.order.id);
    assert.equal(second.razorpayOrderId, first.razorpayOrderId, 'the retry gets the same gateway order, not a new one');
  });
});

test('20 simultaneous redemptions create one order and expose one gateway order', async () => {
  const repo = racyRepo();
  await withOwnerEnv(repo, async () => {
    const results = await Promise.all(Array.from({ length: 20 }, () => handleCreateOrder(request, { ownerUatCode: code })));
    assert.equal(repo.orders.size, 1, 'concurrent requests must not create duplicate orders');
    const gatewayIds = new Set(results.filter((r) => r.success).map((r) => r.razorpayOrderId));
    assert.equal(gatewayIds.size, 1, 'every successful response names the same gateway order');
    const [stored] = repo.orders.values();
    assert.equal([...gatewayIds][0], stored.razorpayOrderId);
    for (const r of results.filter((x) => !x.success)) assert.equal(r.code, 'OWNER_ORDER_PREPARING');
  });
});

test('an interrupted draft is recovered after the grace period, and a fresh one is not', async () => {
  const repo = racyRepo();
  await withOwnerEnv(repo, async () => {
    const first = await handleCreateOrder(request, { ownerUatCode: code });
    const id = first.order.id;
    // Simulate a crash between the database write and the gateway attach.
    const nowIso = new Date().toISOString();
    const draft = { ...repo.orders.get(id), status: 'draft', razorpayOrderId: undefined, createdAt: nowIso, updatedAt: nowIso };
    repo.orders.set(id, draft);
    const fresh = await handleCreateOrder(request, { ownerUatCode: code });
    assert.equal(fresh.success, false);
    assert.equal(fresh.code, 'OWNER_ORDER_PREPARING');
    const old = new Date(Date.now() - 5 * 60_000).toISOString();
    repo.orders.set(id, { ...draft, createdAt: old, updatedAt: old });
    const recovered = await Promise.all([1, 2, 3].map(() => handleCreateOrder(request, { ownerUatCode: code })));
    assert.equal(repo.orders.size, 1);
    const stored = repo.orders.get(id);
    assert.equal(stored.status, 'pending_payment');
    // One recovery attaches; requests arriving after that replay the same order.
    assert.ok(recovered.some((r) => r.success), 'the recovery completes');
    for (const r of recovered.filter((x) => x.success)) assert.equal(r.razorpayOrderId, stored.razorpayOrderId);
    for (const r of recovered.filter((x) => !x.success)) assert.equal(r.code, 'OWNER_ORDER_PREPARING');
    const retry = await handleCreateOrder(request, { ownerUatCode: code });
    assert.equal(retry.success, true, retry.error);
    assert.equal(retry.razorpayOrderId, stored.razorpayOrderId, 'a later retry gets the recovered gateway order');
  });
});

test('scenario A: first attempt never reached Razorpay -> 12 concurrent recoveries create exactly ONE gateway order', async () => {
  const repo = racyRepo();
  const gw = mockGateway({ rejectBeforeCreate: 1 }); // gateway refuses the first POST; nothing is created there
  await withOwnerEnv(repo, async () => {
    const first = await handleCreateOrder(request, { ownerUatCode: code, fetchFn: gw.fetchFn });
    assert.equal(first.code, 'CHECKOUT_UNAVAILABLE');
    assert.equal(gw.created.length, 0, 'precondition: no order exists at Razorpay');
    const [draft] = repo.orders.values();
    assert.equal(draft.status, 'draft');
    assert.equal(draft.razorpayOrderId, undefined, 'precondition: no gateway id recorded');
    makeStale(repo, draft.id);
    const results = await Promise.all(Array.from({ length: 12 }, () => handleCreateOrder(request, { ownerUatCode: code, fetchFn: gw.fetchFn })));
    assert.equal(gw.created.length, 1, 'exactly one gateway order is created by recovery');
    assert.equal(gw.lookups > 0, true, 'recovery looked at Razorpay before creating');
    // Successes are the recovery winner plus requests that arrived after it attached (replays): all one order.
    const won = results.filter((r) => r.success);
    assert.ok(won.length >= 1);
    for (const r of won) assert.equal(r.razorpayOrderId, gw.created[0].id);
    for (const r of results.filter((x) => !x.success)) assert.equal(r.code, 'OWNER_ORDER_PREPARING');
    assert.equal(repo.orders.get(draft.id).razorpayOrderId, gw.created[0].id);
    const later = await Promise.all(Array.from({ length: 5 }, () => handleCreateOrder(request, { ownerUatCode: code, fetchFn: gw.fetchFn })));
    assert.equal(gw.created.length, 1, 'retries after recovery reuse it');
    for (const r of later) assert.equal(r.razorpayOrderId, gw.created[0].id);
  }, GW);
});

for (const failure of ['response lost after Razorpay created the order', 'database attach failed after Razorpay created the order']) {
  test(`scenario B: ${failure} -> 12 concurrent recoveries create NO new gateway order`, async () => {
    const repo = racyRepo();
    const gw = mockGateway({ loseCreateResponses: failure.startsWith('response') ? 1 : 0 });
    const realAttach = repo.attachGatewayOrderAtomic;
    if (failure.startsWith('database')) repo.attachGatewayOrderAtomic = async () => { throw new Error('database timeout'); };
    await withOwnerEnv(repo, async () => {
      const first = await handleCreateOrder(request, { ownerUatCode: code, fetchFn: gw.fetchFn });
      assert.equal(first.code, 'CHECKOUT_UNAVAILABLE', 'the unrecorded gateway order is never shown to the browser');
      assert.equal(gw.created.length, 1, 'precondition: Razorpay holds one order');
      const [draft] = repo.orders.values();
      assert.equal(draft.razorpayOrderId, undefined, 'precondition: our database did not record it');
      repo.attachGatewayOrderAtomic = realAttach;
      makeStale(repo, draft.id);
      const results = await Promise.all(Array.from({ length: 12 }, () => handleCreateOrder(request, { ownerUatCode: code, fetchFn: gw.fetchFn })));
      assert.equal(gw.created.length, 1, 'recovery reconciles with the existing Razorpay order instead of creating another');
      const won = results.filter((r) => r.success);
      assert.ok(won.length >= 1);
      for (const r of won) assert.equal(r.razorpayOrderId, gw.created[0].id, 'every success names the original Razorpay order');
      for (const r of results.filter((x) => !x.success)) assert.equal(r.code, 'OWNER_ORDER_PREPARING');
      assert.equal(repo.orders.get(draft.id).razorpayOrderId, gw.created[0].id);
    }, GW);
  });
}

test('a code whose order was paid, refunded or failed is refused', async () => {
  for (const status of ['paid', 'provisioning', 'fulfilled', 'refunded', 'failed', 'cancelled']) {
    const repo = racyRepo();
    await withOwnerEnv(repo, async () => {
      const first = await handleCreateOrder(request, { ownerUatCode: code });
      repo.orders.set(first.order.id, { ...repo.orders.get(first.order.id), status });
      const again = await handleCreateOrder(request, { ownerUatCode: code });
      assert.equal(again.success, false, status);
      assert.ok(['OWNER_CODE_USED', 'ALREADY_PURCHASED', 'DELIVERY_PENDING'].includes(again.code), `${status} -> ${again.code}`);
      assert.equal(repo.orders.size, 1);
    });
  }
});

test('restrictions still hold: wrong code, email, product or expiry stay paused; no code in logs', async () => {
  const repo = racyRepo();
  await withOwnerEnv(repo, async (logs) => {
    for (const [req, ownerUatCode] of [
      [request, 'z'.repeat(48)],
      [request, undefined],
      [{ ...request, customerEmail: 'someone@example.test' }, code],
      [{ ...request, sku: 'SKU_BOOK_KHALIJI_STORIES' }, code]
    ]) {
      const r = await handleCreateOrder(req, { ownerUatCode });
      assert.equal(r.code, 'SALES_PAUSED');
    }
    assert.equal(repo.orders.size, 0);
    await handleCreateOrder(request, { ownerUatCode: code });
    assert.ok(!logs.join('\n').includes(code), 'the owner code must never be logged');
    assert.ok(![...repo.orders.values()].some((o) => JSON.stringify(o).includes(code)), 'the code is never stored');
  });
  await withOwnerEnv(racyRepo(), async () => {
    const r = await handleCreateOrder(request, { ownerUatCode: code });
    assert.equal(r.code, 'SALES_PAUSED');
  }, { OWNER_UAT_EXPIRES: new Date(Date.now() - 1000).toISOString() });
});

test('a different owner code gets its own single order', async () => {
  const repo = racyRepo();
  await withOwnerEnv(repo, async () => {
    const a = await handleCreateOrder(request, { ownerUatCode: code });
    process.env.OWNER_UAT_CODE_SHA256 = createHash('sha256').update('another-owner-code'.padEnd(48, 'r')).digest('hex');
    const b = await handleCreateOrder(request, { ownerUatCode: 'another-owner-code'.padEnd(48, 'r') });
    assert.equal(b.success, true, b.error);
    assert.notEqual(a.order.id, b.order.id);
    assert.equal(repo.orders.size, 2);
  });
});

test('repositories without atomic support fail closed for owner checkout', async () => {
  const repo = racyRepo();
  delete repo.insertIfAbsent;
  await withOwnerEnv(repo, async () => {
    const r = await handleCreateOrder(request, { ownerUatCode: code });
    assert.equal(r.success, false);
    assert.equal(r.code, 'CHECKOUT_UNAVAILABLE');
    assert.equal(repo.orders.size, 0);
  });
});

test('public checkout (sales enabled) is unchanged: each request is its own order', async () => {
  const repo = racyRepo();
  await withOwnerEnv(repo, async () => {
    const a = await handleCreateOrder({ ...request, customerEmail: 'a@example.test' }, {});
    const b = await handleCreateOrder({ ...request, customerEmail: 'a@example.test' }, {});
    assert.equal(a.success, true, a.error);
    assert.notEqual(a.order.id, b.order.id);
    assert.equal(a.order.metadata.ownerUat, undefined);
  }, { STOREFRONT_SALES_ENABLED: 'true' });
});

/** Minimal PostgREST emulation: primary-key conflicts and conditional PATCH, as Postgres would apply them. */
function fakePostgrest() {
  const rows = new Map();
  const items = new Map();
  const embed = (r) => ({ ...r, storefront_order_items: items.get(r.id) || [] });
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchFn = async (url, init = {}) => {
    await tick();
    const u = new URL(url);
    const table = u.pathname.split('/').pop();
    const prefer = init.headers?.Prefer || '';
    const method = init.method || 'GET';
    if (table === 'storefront_orders' && method === 'POST') {
      const row = JSON.parse(init.body);
      if (rows.has(row.id)) {
        if (prefer.includes('ignore-duplicates')) return json(201, []);
        rows.set(row.id, { ...rows.get(row.id), ...row });
        return json(201, [embed(rows.get(row.id))]);
      }
      rows.set(row.id, row);
      return json(201, [embed(row)]);
    }
    if (table === 'storefront_order_items' && method === 'POST') {
      for (const it of JSON.parse(init.body)) items.set(it.order_id, [...(items.get(it.order_id) || []).filter((x) => x.id !== it.id), it]);
      return json(201, []);
    }
    const id = u.searchParams.get('id')?.replace(/^eq\./, '');
    if (table === 'storefront_orders' && method === 'GET') return json(200, rows.has(id) ? [embed(rows.get(id))] : []);
    if (table === 'storefront_orders' && method === 'PATCH') {
      const cur = rows.get(id);
      const wantStatus = u.searchParams.get('status')?.replace(/^eq\./, '');
      const wantNull = u.searchParams.get('razorpay_order_id') === 'is.null';
      const before = u.searchParams.get('updated_at')?.replace(/^lt\./, '');
      if (!cur || (wantStatus && cur.status !== wantStatus) || (wantNull && cur.razorpay_order_id)) return json(200, []);
      if (before && !(Date.parse(cur.updated_at) < Date.parse(before))) return json(200, []);
      rows.set(id, { ...cur, ...JSON.parse(init.body) });
      return json(200, [embed(rows.get(id))]);
    }
    return json(404, { message: `unhandled ${method} ${u.pathname}` });
  };
  return { rows, fetchFn };
}

test('Supabase repository: concurrent insertIfAbsent has one winner and attach is compare-and-set', async () => {
  const db = fakePostgrest();
  const repo = new SupabaseOrderRepository({ supabaseUrl: 'https://db.example.test', serviceRoleKey: 'mock_service_role', fetchFn: db.fetchFn });
  const now = new Date().toISOString();
  const order = {
    id: '11111111-2222-5333-8444-555555555555', orderNumber: 'PRGN-UAT-TEST0001', customerEmail: email, customerName: 'Owner',
    sku: 'SKU_BUNDLE_ALL_IN_ONE', amountInr: 1998, currency: 'INR', status: 'draft', createdAt: now, updatedAt: now,
    items: [{ id: 'item-1', sku: 'SKU_BOOK_KHALIJI_STORIES', name: 'Reader', targetPlatform: 'reader', unitPriceInr: 499, quantity: 1, provisioningStatus: 'pending' }],
    metadata: { ownerUat: true }
  };
  const claims = await Promise.all(Array.from({ length: 10 }, () => repo.insertIfAbsent(structuredClone(order))));
  assert.equal(claims.filter((c) => c.inserted).length, 1);
  assert.equal(db.rows.size, 1);
  for (const c of claims) assert.equal(c.order.id, order.id);
  const attaches = await Promise.all(['order_A', 'order_B', 'order_C'].map((g) => repo.attachGatewayOrderAtomic(order.id, g)));
  assert.equal(attaches.filter((a) => a.success).length, 1);
  const winner = attaches.find((a) => a.success).order.razorpayOrderId;
  assert.equal(db.rows.get(order.id).razorpay_order_id, winner);
  for (const a of attaches.filter((x) => !x.success)) assert.equal(a.order.razorpayOrderId, winner);
});

test('Supabase repository: leaseStaleDraft has one winner and ignores fresh or attached orders', async () => {
  const db = fakePostgrest();
  const repo = new SupabaseOrderRepository({ supabaseUrl: 'https://db.example.test', serviceRoleKey: 'mock_service_role', fetchFn: db.fetchFn });
  const id = '22222222-3333-5444-8555-666666666666';
  const old = new Date(Date.now() - 5 * 60_000).toISOString();
  db.rows.set(id, { id, order_number: 'PRGN-UAT-LEASE', status: 'draft', razorpay_order_id: null, created_at: old, updated_at: old, customer_email: email, sku: 'SKU_BUNDLE_ALL_IN_ONE', amount_inr: 1998, currency: 'INR', metadata: {} });
  const cutoff = new Date(Date.now() - 2 * 60_000).toISOString();
  const leases = await Promise.all(Array.from({ length: 8 }, () => repo.leaseStaleDraft(id, cutoff)));
  assert.equal(leases.filter(Boolean).length, 1, 'one lease winner');
  assert.equal(await repo.leaseStaleDraft(id, cutoff), null, 'a just-leased draft is not stale');
  db.rows.set(id, { ...db.rows.get(id), updated_at: old, razorpay_order_id: 'order_x', status: 'pending_payment' });
  assert.equal(await repo.leaseStaleDraft(id, cutoff), null, 'an attached order is never leased');
});

test('Local file repository: insertIfAbsent and attach are single-winner', async () => {
  process.env.STOREFRONT_DATA_DIR = mkdtempSync(join(tmpdir(), 'owner-uat-'));
  const { LocalOrderRepository } = await import('../src/lib/storage/order-repository.ts');
  const repo = new LocalOrderRepository();
  const now = new Date().toISOString();
  const order = { id: 'local-owner-1', orderNumber: 'PRGN-UAT-LOCAL', customerEmail: email, customerName: 'O', sku: 'SKU_BUNDLE_ALL_IN_ONE', amountInr: 1998, currency: 'INR', status: 'draft', createdAt: now, updatedAt: now, items: [], metadata: {} };
  await repo.clearForTesting?.();
  const claims = await Promise.all([1, 2, 3, 4].map(() => repo.insertIfAbsent({ ...order })));
  assert.equal(claims.filter((c) => c.inserted).length, 1);
  const attaches = await Promise.all(['g1', 'g2'].map((g) => repo.attachGatewayOrderAtomic(order.id, g)));
  assert.equal(attaches.filter((a) => a.success).length, 1);
  await repo.clearForTesting?.();
});

/** Mock Razorpay Orders API: records every POST /v1/orders and answers GET /v1/orders?receipt=. */
function mockGateway({ delayMs = 0, loseCreateResponses = 0, lookupFails = false, rejectBeforeCreate = 0 } = {}) {
  const created = [];
  let lose = loseCreateResponses;
  let reject = rejectBeforeCreate;
  const stats = { lookups: 0 };
  const fetchFn = async (url, init = {}) => {
    await tick();
    const u = new URL(String(url));
    if (!u.hostname.endsWith('razorpay.com')) throw new Error('unexpected host ' + u.hostname);
    if ((init.method || 'GET') === 'POST') {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      if (reject > 0) { reject--; return new Response('{"error":{"code":"SERVER_ERROR"}}', { status: 503 }); }
      const body = JSON.parse(init.body);
      const o = { id: `order_rzp_${created.length + 1}`, entity: 'order', amount: body.amount, currency: body.currency, receipt: body.receipt, notes: body.notes, status: 'created' };
      created.push(o);
      if (lose > 0) { lose--; throw new Error('socket hang up after the gateway created the order'); }
      return new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    stats.lookups++;
    if (lookupFails) return new Response('{"error":{}}', { status: 502 });
    const receipt = u.searchParams.get('receipt');
    const items = created.filter((o) => o.receipt.includes(receipt)); // docs: "contains"; client checks exact
    return new Response(JSON.stringify({ entity: 'collection', count: items.length, items }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { created, fetchFn, get lookups() { return stats.lookups; } };
}
const GW = { RAZORPAY_KEY_ID: 'rzp_test_gatewaymock', RAZORPAY_KEY_SECRET: 'gateway_mock_secret' };
const makeStale = (repo, id) => {
  const old = new Date(Date.now() - 5 * 60_000).toISOString();
  repo.orders.set(id, { ...repo.orders.get(id), status: 'draft', razorpayOrderId: undefined, createdAt: old, updatedAt: old });
};

test('gateway: 20 concurrent first redemptions with a slow gateway make one Razorpay order', async () => {
  const repo = racyRepo(); const gw = mockGateway({ delayMs: 30 });
  await withOwnerEnv(repo, async () => {
    const rs = await Promise.all(Array.from({ length: 20 }, () => handleCreateOrder(request, { ownerUatCode: code, fetchFn: gw.fetchFn })));
    assert.equal(gw.created.length, 1);
    assert.deepEqual([...new Set(rs.filter((r) => r.success).map((r) => r.razorpayOrderId))], ['order_rzp_1']);
  }, GW);
});

test('gateway: 20 concurrent stale recoveries make no new Razorpay order when the first one exists', async () => {
  const repo = racyRepo(); const gw = mockGateway();
  await withOwnerEnv(repo, async () => {
    const first = await handleCreateOrder(request, { ownerUatCode: code, fetchFn: gw.fetchFn });
    makeStale(repo, first.order.id); // attach record lost, gateway order exists
    const rs = await Promise.all(Array.from({ length: 20 }, () => handleCreateOrder(request, { ownerUatCode: code, fetchFn: gw.fetchFn })));
    assert.equal(gw.created.length, 1, 'the existing gateway order is reused');
    assert.equal(repo.orders.get(first.order.id).razorpayOrderId, 'order_rzp_1');
    for (const r of rs.filter((x) => x.success)) assert.equal(r.razorpayOrderId, 'order_rzp_1');
  }, GW);
});

test('gateway: response lost after create, then recovery reuses that order (no second create)', async () => {
  const repo = racyRepo(); const gw = mockGateway({ loseCreateResponses: 1 });
  await withOwnerEnv(repo, async () => {
    const first = await handleCreateOrder(request, { ownerUatCode: code, fetchFn: gw.fetchFn });
    assert.equal(first.code, 'CHECKOUT_UNAVAILABLE');
    assert.equal(gw.created.length, 1);
    const id = [...repo.orders.keys()][0];
    makeStale(repo, id);
    const again = await handleCreateOrder(request, { ownerUatCode: code, fetchFn: gw.fetchFn });
    assert.equal(again.success, true, again.error);
    assert.equal(again.razorpayOrderId, 'order_rzp_1');
    assert.equal(gw.created.length, 1);
  }, GW);
});

test('gateway: attach failure, then retry reuses the created order', async () => {
  const repo = racyRepo(); const gw = mockGateway();
  const realAttach = repo.attachGatewayOrderAtomic;
  repo.attachGatewayOrderAtomic = async () => { throw new Error('database timeout'); };
  await withOwnerEnv(repo, async () => {
    const first = await handleCreateOrder(request, { ownerUatCode: code, fetchFn: gw.fetchFn });
    assert.equal(first.code, 'CHECKOUT_UNAVAILABLE');
    repo.attachGatewayOrderAtomic = realAttach;
    makeStale(repo, [...repo.orders.keys()][0]);
    const again = await handleCreateOrder(request, { ownerUatCode: code, fetchFn: gw.fetchFn });
    assert.equal(again.success, true, again.error);
    assert.equal(again.razorpayOrderId, 'order_rzp_1');
    assert.equal(gw.created.length, 1);
  }, GW);
});

test('gateway: failed or ambiguous lookup fails closed without creating an order', async () => {
  for (const variant of ['fails', 'ambiguous', 'foreign']) {
    const repo = racyRepo(); const gw = mockGateway({ lookupFails: variant === 'fails' });
    await withOwnerEnv(repo, async () => {
      const first = await handleCreateOrder(request, { ownerUatCode: code, fetchFn: gw.fetchFn });
      const id = first.order.id;
      if (variant === 'ambiguous') gw.created.push({ ...gw.created[0], id: 'order_rzp_dup' });
      if (variant === 'foreign') gw.created[0].notes = { storefront_order_id: 'someone-else' };
      makeStale(repo, id);
      const before = gw.created.length;
      const r = await handleCreateOrder(request, { ownerUatCode: code, fetchFn: gw.fetchFn });
      assert.equal(r.code, 'CHECKOUT_UNAVAILABLE', variant);
      assert.equal(gw.created.length, before, `${variant}: no new gateway order`);
    }, GW);
  }
});

test('gateway: a receipt that merely contains ours is ignored (exact match only)', async () => {
  const repo = racyRepo(); const gw = mockGateway();
  await withOwnerEnv(repo, async () => {
    const first = await handleCreateOrder(request, { ownerUatCode: code, fetchFn: gw.fetchFn });
    gw.created[0].receipt = gw.created[0].receipt + '-X'; // a different receipt containing ours
    makeStale(repo, first.order.id);
    const r = await handleCreateOrder(request, { ownerUatCode: code, fetchFn: gw.fetchFn });
    assert.equal(r.success, true, r.error);
    assert.equal(gw.created.length, 2, 'no exact match, so one new order is created');
    assert.equal(r.razorpayOrderId, 'order_rzp_2');
  }, GW);
});

test('gateway calls are time-bounded well inside the 2-minute recovery lease (Codex review)', async () => {
  const { RAZORPAY_ORDER_TIMEOUT_MS } = await import('../src/lib/razorpay.ts');
  assert.ok(2 * RAZORPAY_ORDER_TIMEOUT_MS <= 60_000, 'lookup + create must fit in half the lease');
  const repo = racyRepo(); const gw = mockGateway(); const signals = [];
  const fetchFn = (url, init = {}) => { signals.push(init.signal); return gw.fetchFn(url, init); };
  await withOwnerEnv(repo, async () => {
    const first = await handleCreateOrder(request, { ownerUatCode: code, fetchFn });
    makeStale(repo, first.order.id);
    await handleCreateOrder(request, { ownerUatCode: code, fetchFn });
  }, GW);
  assert.ok(signals.length >= 2);
  for (const s of signals) assert.ok(s instanceof AbortSignal, 'every Razorpay call carries a timeout signal');
});

test('recovery refuses a draft whose line items were never written (peer review, 29 Nov)', async () => {
  for (const damage of ['no items', 'one item missing', 'wrong amount']) {
    const repo = racyRepo(); const gw = mockGateway({ rejectBeforeCreate: 1 });
    await withOwnerEnv(repo, async () => {
      await handleCreateOrder(request, { ownerUatCode: code, fetchFn: gw.fetchFn }); // leaves a draft, no gateway order
      const [draft] = repo.orders.values();
      const broken = damage === 'no items' ? { ...draft, items: [] }
        : damage === 'one item missing' ? { ...draft, items: draft.items.slice(1) }
        : { ...draft, amountInr: 1 };
      repo.orders.set(draft.id, broken);
      makeStale(repo, draft.id);
      const r = await handleCreateOrder(request, { ownerUatCode: code, fetchFn: gw.fetchFn });
      assert.equal(r.success, false, damage);
      assert.equal(r.code, 'CHECKOUT_UNAVAILABLE', damage);
      assert.equal(gw.created.length, 0, `${damage}: no gateway order for an incomplete draft`);
    }, GW);
  }
  // A complete draft is still recovered normally.
  const repo = racyRepo(); const gw = mockGateway({ rejectBeforeCreate: 1 });
  await withOwnerEnv(repo, async () => {
    await handleCreateOrder(request, { ownerUatCode: code, fetchFn: gw.fetchFn });
    const [draft] = repo.orders.values();
    assert.ok(draft.items.length >= 2, 'bundle draft carries its items');
    makeStale(repo, draft.id);
    const r = await handleCreateOrder(request, { ownerUatCode: code, fetchFn: gw.fetchFn });
    assert.equal(r.success, true, r.error);
    assert.equal(gw.created.length, 1);
  }, GW);
});
