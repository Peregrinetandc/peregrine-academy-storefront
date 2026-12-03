import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchMeta, fetchRazorpay, fetchOrders } from '../src/lib/commercial/sources.ts';
import { classifyPayments, checkFulfilment, computeDay, detectAlerts, buildReport, istParts } from '../src/lib/commercial/analysis.ts';
import { runCommercialMonitor, readHealth } from '../src/lib/commercial/monitor.ts';

const ad = (id, name, date, spend, extra = {}) => ({ ad_id: id, ad_name: name, date_start: date, spend: String(spend), impressions: '4000', reach: '3000', inline_link_clicks: '60', inline_link_click_ctr: '1.5', cost_per_inline_link_click: '2.5', actions: [{ action_type: 'landing_page_view', value: '40' }, { action_type: 'offsite_conversion.fb_pixel_initiate_checkout', value: '3' }, ...(extra.purchases ? [{ action_type: 'offsite_conversion.fb_pixel_purchase', value: String(extra.purchases) }] : [])], action_values: extra.purchases ? [{ action_type: 'offsite_conversion.fb_pixel_purchase', value: String(extra.value) }] : [] });
const ORDERS = [
  { id: 'o1', order_number: 'PRGN-1001', sku: 'SKU_BUNDLE_ALL_IN_ONE', amount_inr: 1998, status: 'fulfilled', razorpay_order_id: 'order_A', razorpay_payment_id: 'pay_A', created_at: '2026-12-04T06:00:00Z', payment_verified_at: '2026-12-04T06:01:00Z', metadata: { attribution: { utm_source: 'facebook', utm_content: 'a2_static', consent: 'granted' }, emails: { delivered: { sent: true } } }, storefront_order_items: [{ sku: 'x', target_platform: 'LMS', provisioning_status: 'granted', access_granted_at: '2026-12-04T06:01:10Z' }, { sku: 'y', target_platform: 'BOOK_READER', provisioning_status: 'granted', access_granted_at: '2026-12-04T06:01:10Z', claim_url: 'u' }] },
  { id: 'o2', order_number: 'PRGN-UAT-7', sku: 'SKU_LMS_COURSE', amount_inr: 1499, status: 'fulfilled', razorpay_order_id: 'order_T', created_at: '2026-12-04T07:00:00Z', metadata: { ownerUat: true }, storefront_order_items: [] },
  { id: 'o3', order_number: 'PRGN-1002', sku: 'SKU_BOOK_KHALIJI_STORIES', amount_inr: 499, status: 'partially_provisioned', razorpay_order_id: 'order_B', created_at: '2026-12-04T08:00:00Z', payment_verified_at: '2026-12-04T08:00:30Z', metadata: { attribution: {} }, storefront_order_items: [{ sku: 'z', target_platform: 'BOOK_READER', provisioning_status: 'failed', last_error: 'reader 503' }] }
];
const PAYMENTS = [
  { id: 'pay_A', order_id: 'order_A', status: 'captured', method: 'upi', amount: 199800, fee: 3996, tax: 719, amount_refunded: 0, created_at: Date.parse('2026-12-04T06:00:50Z') / 1000 },
  { id: 'pay_A2', order_id: 'order_A', status: 'captured', method: 'upi', amount: 199800, fee: 3996, tax: 719, amount_refunded: 0, created_at: Date.parse('2026-12-04T06:02:00Z') / 1000 },
  { id: 'pay_T', order_id: 'order_T', status: 'captured', amount: 149900, created_at: Date.parse('2026-12-04T07:00:30Z') / 1000 },
  { id: 'pay_B', order_id: 'order_B', status: 'captured', amount: 49900, fee: 998, tax: 180, created_at: Date.parse('2026-12-04T08:00:20Z') / 1000 },
  { id: 'pay_F', order_id: 'order_C', status: 'failed', amount: 49900, error_reason: 'payment_cancelled', created_at: Date.parse('2026-12-04T09:00:00Z') / 1000 },
  { id: 'pay_X', order_id: 'order_other', status: 'captured', amount: 9900, created_at: Date.parse('2026-12-04T09:30:00Z') / 1000 }
];
const ENV = { META_CAPI_ACCESS_TOKEN: 'METATOKEN_SECRET', RAZORPAY_KEY_ID: 'rzp_live_x', RAZORPAY_KEY_SECRET: 'RZP_SECRET', SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_ROLE_KEY: 'SVC_SECRET' };

function world(opts = {}) {
  const calls = []; const db = { commercial_runs: new Map(), commercial_daily_reports: new Map(), commercial_alerts: new Map(), other: [] }; const emails = [];
  const fetchFn = async (url, init = {}) => {
    const u = String(url); const method = init.method || 'GET'; calls.push({ u, method, headers: init.headers || {} });
    if (u.startsWith('https://graph.facebook.com')) {
      if (opts.metaAuthFail) return new Response(JSON.stringify({ error: { code: 200, message: 'Ad account owner has NOT grant ads_read permission' } }), { status: 403 });
      if (u.includes('/ads?')) return Response.json({ data: [{ id: 'a1', name: 'A1 Founder Video', effective_status: 'ACTIVE' }, { id: 'a2', name: 'A2 Static Poster', effective_status: opts.a2Status || 'ACTIVE' }] });
      if (u.includes('level=ad')) return Response.json({ data: [ad('a1', 'A1 Founder Video', '2026-12-03', 80), ad('a2', 'A2 Static Poster', '2026-12-03', 60), ad('a1', 'A1 Founder Video', '2026-12-04', 150), ad('a2', 'A2 Static Poster', '2026-12-04', 140, { purchases: 1, value: 1998 })] });
      if (u.includes('level=account')) return Response.json({ data: [{ date_start: '2026-12-03', spend: '140' }, { date_start: '2026-12-04', spend: '290' }] });
      if (u.includes('/120256131162340063?')) return Response.json({ effective_status: 'ACTIVE', daily_budget: '30000' });
      return Response.json({ account_status: 1, disable_reason: 0, funding_source_details: { display_string: 'Available balance (₹3,086.00 INR)' }, amount_spent: '43000' });
    }
    if (u.startsWith('https://api.razorpay.com')) { if (u.includes('/payments')) return Response.json({ items: u.includes('skip=0') ? PAYMENTS : [] }); return Response.json({ items: [] }); }
    if (u.startsWith('https://peregrineacademy.in')) return new Response('ok', { status: opts.siteDown ? 503 : 200 });
    if (u.startsWith('https://api.resend.com')) { emails.push(JSON.parse(init.body)); return Response.json({ id: 'em' }); }
    if (u.startsWith('https://db.example/rest/v1/')) {
      const table = u.slice('https://db.example/rest/v1/'.length).split('?')[0];
      if (opts.noTables && table.startsWith('commercial_')) return new Response(JSON.stringify({ code: 'PGRST205' }), { status: 404 });
      if (table === 'storefront_orders') return Response.json(ORDERS);
      const body = init.body ? JSON.parse(init.body) : null; const prefer = init.headers?.Prefer || '';
      const keyOf = { commercial_runs: (r) => r.run_slot, commercial_daily_reports: (r) => r.report_date, commercial_alerts: (r) => r.alert_key + '|' + r.alert_date }[table];
      if (keyOf) {
        const m = db[table];
        if (method === 'GET') return Response.json([...m.values()].sort((a, b) => String(b.started_at || '').localeCompare(String(a.started_at || ''))));
        if (method === 'POST') { const rows = Array.isArray(body) ? body : [body]; const created = []; for (const r of rows) { const k = keyOf(r); if (m.has(k)) { if (prefer.includes('merge')) Object.assign(m.get(k), r); } else { m.set(k, { ...r }); created.push(r); } } return prefer.includes('representation') ? Response.json(created) : new Response(null, { status: 201 }); }
        if (method === 'PATCH') { const v = decodeURIComponent(u.match(/=eq\.([^&]+)/)[1]); const row = m.get(v); if (row) Object.assign(row, body); return new Response(null, { status: 204 }); }
      }
      db.other.push({ table, method, body }); return new Response(null, { status: 201 });
    }
    throw new Error('unexpected ' + u);
  };
  return { fetchFn, calls, db, emails };
}
Object.assign(process.env, { EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 'RESEND_SECRET', EMAIL_FROM: 'reports@peregrineacademy.in' });

test('IST helpers', () => {
  assert.deepEqual(istParts(new Date('2026-12-03T14:22:00Z')), { date: '2026-12-03', minute: 1192 });
});

test('Meta: GET only, token in header (never URL), daily rows and balance', async () => {
  const w = world(); const m = await fetchMeta(ENV, '2026-12-04', w.fetchFn);
  assert.equal(m.available, true); assert.equal(m.adDays.length, 4); assert.equal(m.account.balanceInr, 3086); assert.equal(m.campaign.dailyBudget, 300);
  for (const c of w.calls) { assert.equal(c.method, 'GET'); assert.ok(!c.u.includes('METATOKEN')); assert.equal(c.headers.Authorization, 'Bearer METATOKEN_SECRET'); }
});

test('Meta permission failure is reported as auth failure, without the token', async () => {
  const m = await fetchMeta(ENV, '2026-12-04', world({ metaAuthFail: true }).fetchFn);
  assert.equal(m.available, false); assert.equal(m.authFailure, true); assert.doesNotMatch(m.reason, /METATOKEN/);
});

test('reads prefer the separate META_ADS_READ_TOKEN when configured', async () => {
  const w = world(); await fetchMeta({ ...ENV, META_ADS_READ_TOKEN: 'READONLY' }, '2026-12-04', w.fetchFn);
  assert.ok(w.calls.every((c) => c.headers.Authorization === 'Bearer READONLY'));
});

test('reconciliation: genuine, duplicate, owner test, failed and non-storefront payments are separated', async () => {
  const w = world();
  const [rzp, orders] = [await fetchRazorpay(ENV, '2026-12-03T00:00:00Z', '2026-12-05T00:00:00Z', w.fetchFn), await fetchOrders(ENV, w.fetchFn)];
  assert.ok(w.calls.filter((c) => c.u.includes('api.razorpay.com')).every((c) => c.method === 'GET' && c.headers.Authorization.startsWith('Basic ') && !c.u.includes('SECRET')));
  const c = Object.fromEntries(classifyPayments(rzp, orders).map((p) => [p.id, p.classification]));
  assert.deepEqual(c, { pay_A: 'genuine', pay_A2: 'duplicate', pay_T: 'owner_test', pay_B: 'genuine', pay_F: 'failed', pay_X: 'other' });
  const ff = checkFulfilment(orders, new Date('2026-12-04T12:00:00Z'));
  assert.equal(ff.length, 2); assert.equal(ff.find((f) => f.orderNumber === 'PRGN-1001').ok, true);
  assert.match(ff.find((f) => f.orderNumber === 'PRGN-1002').issues.join(), /BOOK_READER grant failed/);
});

test('report: actual vs Meta-attributed figures, fees, contribution, alerts, no PII or secrets', async () => {
  const w = world(); const now = new Date('2026-12-04T14:30:00Z');
  const inp = { meta: await fetchMeta(ENV, '2026-12-04', w.fetchFn), rzp: await fetchRazorpay(ENV, 'x' && '2026-12-03T00:00:00Z', '2026-12-05T00:00:00Z', w.fetchFn), orders: await fetchOrders(ENV, w.fetchFn), website: { up: true, detail: 'ok' } };
  const d = computeDay('2026-12-04', inp, {}, now);
  assert.equal(d.sales.cum.orders, 2); assert.equal(d.sales.cum.gross, 2497); assert.equal(d.sales.cum.metaTagged, 1); assert.equal(d.sales.cum.duplicates, 1); assert.equal(d.sales.cum.ownerTests, 1);
  assert.equal(Math.round(d.sales.cum.fees * 100) / 100, 58.93);
  assert.equal(d.ads.cum.spend, 430); assert.equal(Math.round(d.metrics.roas * 100) / 100, 4.65); assert.equal(Math.round(d.metrics.blended * 100) / 100, 5.81);
  assert.equal(Math.round(d.metrics.contribution * 100) / 100, Math.round((2497 - 430 * 1.18 - 58.93) * 100) / 100);
  const alerts = detectAlerts(d, inp, now); const keys = alerts.map((a) => a.key).join(' ');
  assert.match(keys, /first_genuine_sale/); assert.match(keys, /duplicate_payments/); assert.match(keys, /fulfilment:PRGN-1002/);
  const rep = buildReport(d, inp, alerts, now);
  assert.equal(rep.status, 'RED'); assert.match(rep.text, /Meta-attributed revenue: ₹1,998/); assert.match(rep.text, /net collected ₹2,497/); assert.match(rep.text, /Estimated contribution \(not net profit\)/);
  assert.doesNotMatch(rep.text + JSON.stringify(rep.summary), /SECRET|@|customer_email/);
});

test('unavailable data is never shown as zero', () => {
  const U = { available: false, reason: 'x' };
  const inp = { meta: U, rzp: U, orders: U, website: null };
  const d = computeDay('2026-12-04', inp, {}); const rep = buildReport(d, inp, detectAlerts(d, inp), new Date('2026-12-04T14:30:00Z'));
  for (const label of ["Today's advertising expenditure", 'Cumulative genuine paid orders', 'Actual sales revenue', 'ROAS', 'Remaining prepaid balance']) assert.match(rep.text, new RegExp(`${label}: unavailable`));
  assert.doesNotMatch(rep.text, /₹0\b/);
});

test('balance falls back to a labelled estimate when the API does not expose it', async () => {
  const w = world(); const meta = await fetchMeta(ENV, '2026-12-04', w.fetchFn); meta.account.balanceInr = null; meta.account.balanceText = null;
  const d = computeDay('2026-12-04', { meta, rzp: { available: false, reason: 'x' }, orders: { available: false, reason: 'x' }, website: null }, {});
  assert.equal(d.balance.source, 'estimate'); assert.equal(Math.round(d.balance.inr * 100) / 100, Math.round((3593.4 - 430 * 1.18) * 100) / 100); assert.match(d.balance.text, /estimate/);
});

test('run: one report per IST date, back-fill, alert de-duplication, duplicate-run guard', async () => {
  const w = world();
  const r1 = await runCommercialMonitor(ENV, new Date('2026-12-04T14:22:00Z'), w.fetchFn); // 4 Dec 19:52 IST; 3 Dec missed
  assert.equal(r1.skipped, false); assert.deepEqual(r1.backfilled, ['2026-12-03']); assert.equal(r1.sent, true);
  assert.equal(w.db.commercial_runs.get('2026-12-04T14').status, 'ok');
  const again = await runCommercialMonitor(ENV, new Date('2026-12-04T14:40:00Z'), w.fetchFn); // same hour slot
  assert.equal(again.skipped, true);
  const r2 = await runCommercialMonitor(ENV, new Date('2026-12-04T15:22:00Z'), w.fetchFn);
  assert.equal(r2.sent, false); assert.equal(r2.alerts.length, 0);
  assert.equal(w.emails.filter((e) => /Daily Commercial Report 2026-12-04/.test(e.subject)).length, 1);
  assert.equal(w.emails.filter((e) => /first genuine paying customer/.test(e.subject)).length, 1);
  assert.ok(w.db.other.some((o) => o.table === 'commercial_payments' && o.body.length === 5));
  assert.ok(w.db.commercial_daily_reports.get('2026-12-04').emailed_at);
  assert.ok(w.calls.filter((c) => /graph.facebook|razorpay/.test(c.u)).every((c) => c.method === 'GET'));
});

test('run: before 19:52 IST no daily email; missed hours trigger a gap alert', async () => {
  const w = world();
  await runCommercialMonitor(ENV, new Date('2026-12-04T05:22:00Z'), w.fetchFn);
  const r = await runCommercialMonitor(ENV, new Date('2026-12-04T09:22:00Z'), w.fetchFn); // 3 hourly runs missed
  assert.equal(r.sent, false); assert.ok(r.alerts.some((a) => /No successful monitoring run/.test(a)));
});

test('run: works without monitoring tables (alerts + report still sent, idempotent by day)', async () => {
  const w = world({ noTables: true });
  const r = await runCommercialMonitor(ENV, new Date('2026-12-04T14:22:00Z'), w.fetchFn);
  assert.equal(r.storage, false); assert.equal(r.sent, true);
  assert.ok(w.emails.every((e) => !JSON.stringify(e).includes('SECRET')));
});

test('run: Meta auth failure raises a RED alert (no token in text) and the function does not probe its own site', async () => {
  const w = world({ metaAuthFail: true });
  const r = await runCommercialMonitor(ENV, new Date('2026-12-04T10:22:00Z'), w.fetchFn);
  assert.equal(r.status, 'RED'); assert.ok(r.alerts.some((a) => /authentication\/permission failure/.test(a)));
  assert.ok(!w.calls.some((c) => c.u.startsWith('https://peregrineacademy.in')));
  assert.ok(r.alerts.every((a) => !a.includes('METATOKEN')));
});

test('Meta permission failure reports token identity and scopes', async () => {
  const f = async (url) => {
    const u = String(url);
    if (u.includes('/me/permissions')) return Response.json({ data: [{ permission: 'ads_management', status: 'granted' }, { permission: 'ads_read', status: 'declined' }] });
    if (u.includes('/me?')) return Response.json({ id: '61596979804313', name: 'Conversions API System User' });
    return new Response(JSON.stringify({ error: { code: 10, message: '(#10) Permission Denied' } }), { status: 400 });
  };
  const m = await fetchMeta(ENV, '2026-12-04', f);
  assert.equal(m.authFailure, true); assert.match(m.reason, /61596979804313/); assert.match(m.reason, /ads_management,ads_read\(declined\)/); assert.doesNotMatch(m.reason, /METATOKEN/);
});

test('Razorpay key id falls back to NEXT_PUBLIC_RAZORPAY_KEY_ID (production naming)', async () => {
  const w = world(); const env = { ...ENV, RAZORPAY_KEY_ID: undefined, NEXT_PUBLIC_RAZORPAY_KEY_ID: 'rzp_live_pub' };
  const r = await fetchRazorpay(env, '2026-12-03T00:00:00Z', '2026-12-05T00:00:00Z', w.fetchFn);
  assert.equal(r.available, true);
  assert.ok(w.calls.some((c) => c.headers.Authorization === 'Basic ' + Buffer.from('rzp_live_pub:RZP_SECRET').toString('base64')));
});

test('health reports missing tables instead of throwing', async () => {
  const h = await readHealth(ENV, new Date(), world({ noTables: true }).fetchFn);
  assert.equal(h.ok, false); assert.equal(h.reason, 'history tables not installed');
});
