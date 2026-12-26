// Simulated only: no request reaches Meta, Razorpay or a customer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
import { buildMetaPurchasePayload, reportQualifiedLead, reportRefund, reportVerifiedPurchase } from '../src/lib/conversions.ts';
import { handleCreateOrder, handleRazorpayWebhook, sanitizeAttribution, setOrderRepositoryForTesting } from '../src/api/orders.ts';
import { LocalOrderRepository } from '../src/lib/storage/order-repository.ts';
import { serverConversionsAllowed } from '../src/lib/environment.ts';
import { channelOf, checkFulfilment } from '../src/lib/commercial/analysis.ts';

const live = async (fn) => { const keep = { ...process.env }; Object.assign(process.env, { NODE_ENV: 'production', CONTEXT: 'production', META_PIXEL_ID: '1', META_CAPI_ACCESS_TOKEN: 't' }); delete process.env.META_CAPI_TEST_EVENT_CODE; try { return await fn(); } finally { for (const k in process.env) if (!(k in keep)) delete process.env[k]; Object.assign(process.env, keep); } };
const net = () => { const sent = []; return { sent, fetchFn: async (url, init) => { sent.push({ url: String(url), body: JSON.parse(init.body) }); return { ok: true, status: 200, json: async () => ({}) }; } }; };
const sale = (attribution = { consent: 'granted' }, over = {}) => ({ id: 'o', orderNumber: 'PRGN-20261226-AAAAAA', customerEmail: 'Buyer@Example.com', sku: 'SKU_BOOK_KHALIJI_STORIES', amountInr: 249.5, currency: 'INR', status: 'refunded', razorpayPaymentId: 'pay_1', paymentVerifiedAt: '2026-12-26T06:00:00Z', items: [], metadata: { attribution }, ...over });
const refund = { id: 'rfnd_1', paymentId: 'pay_1', amountPaise: 24950 };

test('a refund is reported once per refund id, in INR, linked to its order', () => live(async () => {
  const n = net(); assert.deepEqual(await reportRefund(sale(), refund, n), { sent: true });
  const [e] = n.sent[0].body.data;
  assert.equal(e.event_name, 'Refund'); assert.equal(e.event_id, 'rfnd_1');
  assert.deepEqual([e.custom_data.value, e.custom_data.currency, e.custom_data.order_id], [249.5, 'INR', 'PRGN-20261226-AAAAAA']);
  assert.doesNotMatch(JSON.stringify(n.sent[0].body), /buyer@example/i);
}));

test('refunds follow the same rules as sales: no consent, owner test or duplicate charge sends nothing', () => live(async () => {
  const n = net();
  for (const [o, r, why] of [[sale({ consent: 'unset' }), refund, 'consent_not_granted'], [sale({ consent: 'denied' }), refund, 'consent_denied'], [sale(undefined, { metadata: { ownerUat: true, attribution: { consent: 'granted' } } }), refund, 'owner_uat'], [sale(), { ...refund, paymentId: 'pay_2' }, 'duplicate_charge']])
    assert.deepEqual(await reportRefund(o, r, n), { sent: false, reason: why });
  assert.equal(n.sent.length, 0);
}));

test('an unpaid order never becomes a Purchase', () => live(async () => {
  const n = net();
  for (const over of [{ status: 'pending_payment', razorpayPaymentId: undefined }, { status: 'pending_payment' }, { status: 'draft' }]) assert.equal((await reportVerifiedPurchase(sale(undefined, over), n)).reason, 'not_verified');
  assert.equal(n.sent.length, 0);
}));

test('a qualified lead needs agreement, a reference and a country code; only a hashed phone leaves', () => live(async () => {
  const n = net(), ok = { ref: 'K7Q2MX', phone: '+971 50 123 4567', consent: true };
  assert.equal((await reportQualifiedLead({ ...ok, consent: false }, n)).reason, 'consent_not_granted');
  assert.equal((await reportQualifiedLead({ ...ok, ref: 'x' }, n)).reason, 'invalid_ref');
  assert.equal((await reportQualifiedLead({ ...ok, phone: '501234567' }, n)).reason, 'phone_needs_country_code');
  assert.equal(n.sent.length, 0);
  assert.equal((await reportQualifiedLead(ok, n)).sent, true);
  const [e] = n.sent[0].body.data;
  assert.deepEqual([e.event_name, e.action_source, e.event_id], ['QualifiedLead', 'system_generated', 'lead-K7Q2MX']);
  assert.deepEqual(e.user_data, { ph: [crypto.createHash('sha256').update('971501234567').digest('hex')] });
}));

test('outside production nothing is sent', async () => {
  const n = net(); process.env.META_PIXEL_ID = '1'; process.env.META_CAPI_ACCESS_TOKEN = 't';
  try { assert.equal((await reportQualifiedLead({ ref: 'K7Q2MX', phone: '+971501234567', consent: true }, n)).reason, 'not_production'); } finally { delete process.env.META_PIXEL_ID; delete process.env.META_CAPI_ACCESS_TOKEN; }
  assert.equal(n.sent.length, 0);
});

test('the browser user agent is kept and sent only with consent; the page cannot set it', async () => {
  const make = async (consent) => { setOrderRepositoryForTesting(new LocalOrderRepository()); return handleCreateOrder({ sku: 'SKU_BOOK_KHALIJI_STORIES', customerEmail: `${consent}@example.com`, customerName: 'T', metadata: { attribution: { consent, lead_ref: 'K7Q2MX', client_user_agent: 'forged' } } }, { razorpayKeyId: 'rzp_test_y', razorpayKeySecret: 'mock_secret_for_test', userAgent: 'Phone/1' }); };
  const yes = await make('granted'), no = await make('denied');
  assert.equal(yes.success, true, yes.error);
  assert.equal(yes.order.metadata.attribution.client_user_agent, 'Phone/1'); assert.equal(yes.order.metadata.attribution.lead_ref, 'K7Q2MX');
  assert.equal(no.order.metadata.attribution.client_user_agent, undefined);
  assert.equal(buildMetaPurchasePayload({ ...sale(), metadata: yes.order.metadata }).data[0].user_data.client_user_agent, 'Phone/1');
  assert.equal(sanitizeAttribution({ lead_ref: 'drop table' }).lead_ref, undefined);
});

test('a refund webhook reports to Meta once, even when Razorpay sends it twice', () => live(async () => {
  const repo = new LocalOrderRepository(); setOrderRepositoryForTesting(repo);
  const o = sale({ consent: 'granted' }, { id: 'o9', status: 'fulfilled', razorpayOrderId: 'order_9', customerName: 'T', createdAt: '2026-12-26T06:00:00Z', updatedAt: '2026-12-26T06:00:00Z', amountInr: 499 }); await repo.save(o);
  const raw = JSON.stringify({ event: 'refund.processed', payload: { refund: { entity: { id: 'rfnd_9', payment_id: 'pay_1', amount: 10000, currency: 'INR', status: 'processed' } }, payment: { entity: { id: 'pay_1', order_id: 'order_9' } } } });
  const sig = crypto.createHmac('sha256', 'w').update(raw).digest('hex'), n = net();
  for (let i = 0; i < 2; i++) assert.equal((await handleRazorpayWebhook(raw, sig, { webhookSecret: 'w', fetchFn: n.fetchFn })).success, true);
  const meta = n.sent.filter((s) => s.url.includes('graph.facebook.com'));
  assert.equal(meta.length, 1); assert.equal(meta[0].body.data[0].custom_data.value, 100);
}));

test('sale sources are stated on evidence; no evidence is unknown', () => {
  const c = (attribution) => channelOf({ attribution });
  assert.equal(c({ utm_source: 'facebook', utm_medium: 'paid_social' }), 'meta_paid');
  assert.equal(c({ utm_source: 'instagram', utm_medium: 'cpc' }), 'meta_paid');
  assert.equal(c({ fbclid: 'x' }), 'meta_unconfirmed'); assert.equal(c({ utm_source: 'instagram', utm_medium: 'bio' }), 'meta_unconfirmed');
  assert.equal(c({ lead_ref: 'K7Q2MX' }), 'whatsapp'); assert.equal(c({ utm_source: 'newsletter' }), 'other_tagged'); assert.equal(c({}), 'unknown');
});

test('the monitor checks access for Course sales under the product code actually sold', () => {
  const [r] = checkFulfilment({ available: true, orders: [{ id: '1', orderNumber: 'P', sku: 'SKU_LMS_SPOKEN_ARABIC', status: 'fulfilled', ownerTest: false, attribution: {}, emails: {}, items: [], createdAt: '2026-12-20T00:00:00Z', paidAt: '2026-12-20T00:00:00Z' }] });
  assert.equal(r.ok, false); assert.match(r.issues.join(), /LMS entitlement row missing/);
});

test('WhatsApp links carry one stable reference and the ad name, without needing ad consent', () => {
  const store = new Map(), window = { location: { search: '?utm_source=facebook&utm_content=A4 founder', origin: 'https://x', pathname: '/' } };
  const ctx = { window, URL, URLSearchParams, crypto: globalThis.crypto, Uint8Array, Array, JSON, Date, RegExp, String, localStorage: { getItem: () => null, setItem() {} }, sessionStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) }, document: { cookie: '', querySelector: () => null, getElementById: () => null } };
  vm.runInNewContext(fs.readFileSync(new URL('../public/tracking.js', import.meta.url), 'utf8'), ctx);
  const a = { href: 'https://wa.me/917012756374?text=Hi%20there%20%5BSEG%3AARABIC%5D' }, b = { ...a };
  window.paTagWhatsAppLink(a); const once = a.href; window.paTagWhatsAppLink(a); window.paTagWhatsAppLink(b);
  const text = new URL(a.href).searchParams.get('text');
  assert.match(text, /^Hi there \[SEG:ARABIC\] \(Ref [A-HJ-NP-Z2-9]{6} A4-founder\)$/); assert.equal(a.href, once); assert.equal(b.href, a.href);
  assert.equal(window.paGetAttribution().lead_ref, text.match(/Ref (\w{6})/)[1]);
});

test('the dashboard receives sale sources and labels every product code sold', () => {
  const analysis = fs.readFileSync(new URL('../src/lib/commercial/analysis.ts', import.meta.url), 'utf8'), page = fs.readFileSync(new URL('../public/ops/commercial.html', import.meta.url), 'utf8');
  assert.match(analysis, /byChannel: s\?\.cum\.byChannel \?\? null/); assert.match(page, /n\.byChannel/);
  for (const sku of ['SKU_BOOK_KHALIJI_STORIES', 'SKU_LMS_SPOKEN_ARABIC', 'SKU_BUNDLE_ALL_IN_ONE']) assert.ok(page.includes(sku), sku);
});

test('the privacy policy describes what is really sent, in both copies', () => {
  for (const p of ['privacy-policy.html', 'privacy-policy/index.html']) {
    const t = fs.readFileSync(new URL('../public/' + p, import.meta.url), 'utf8');
    for (const re of [/SHA-256 hashed/, /refund/i, /user agent/, /random reference/, /If you tell us that you agree/]) assert.match(t, re, p);
  }
});

test('a test deployment can never send to the live Meta dataset, because Meta counts test events', () => {
  const env = { CONTEXT: 'deploy-preview', META_CAPI_TEST_EVENT_CODE: 'TEST1' };
  assert.equal(serverConversionsAllowed({ ...env, META_PIXEL_ID: '1155217400305990' }), false);
  assert.equal(serverConversionsAllowed({ ...env, NEXT_PUBLIC_META_PIXEL_ID: '1155217400305990' }), false);
  assert.equal(serverConversionsAllowed({ ...env, META_PIXEL_ID: '42' }), true);
  assert.equal(serverConversionsAllowed({ CONTEXT: 'production', NODE_ENV: 'production', META_PIXEL_ID: '1155217400305990' }), true);
});

test('phones are hashed with a country code, so Meta can match them; ambiguous numbers are left out', () => {
  const ph = (customerPhone) => buildMetaPurchasePayload(sale(undefined, { customerPhone })).data[0].user_data.ph;
  const h = (d) => [crypto.createHash('sha256').update(d).digest('hex')];
  for (const p of ['9876543210', '98765 43210', '09876543210', '+91 98765 43210', '919876543210', '00919876543210']) assert.deepEqual(ph(p), h('919876543210'), p);
  assert.deepEqual(ph('+965 5012 3456'), h('96550123456')); assert.deepEqual(ph('+971501234567'), h('971501234567'));
  for (const p of ['50123456', '501234567', '', undefined]) assert.equal(ph(p), undefined);
});

test('browser and server send the same event name and id for one sale', async () => {
  const [e] = buildMetaPurchasePayload(sale()).data; const tags = fs.readFileSync(new URL('../public/tracking.js', import.meta.url), 'utf8');
  assert.equal(e.event_id, 'PRGN-20261226-AAAAAA'); assert.equal(e.event_name, 'Purchase');
  assert.match(tags, /const transactionId = order\?\.orderNumber/); assert.match(tags, /fbq\('track', 'Purchase', pixelPayload, \{ eventID: transactionId \}\)/);
});
