/**
 * Pure reconciliation, profitability and alert logic (no I/O). Inputs come from sources.ts.
 * Rules: unavailable data is reported as "unavailable" (never 0); Meta-attributed and actual Razorpay
 * figures are shown side by side and never forced to match; reports carry order numbers, never customer
 * contact details; estimated contribution is never called profit.
 */
import { LAUNCH_AT, LAUNCH_DATE, type AdDay, type Env, type MetaSnapshot, type Metrics, type OrdersData, type OrderRec, type RazorpayData, type RzpPayment } from './sources.ts';

export const GST = 0.18;
export const TARGETS = { roas: 3, ctr: 1.5, cpc: 10, cpaMax: 800, lowBalance: 600, dailyCap: 525, testAllocation: 3000 };
export const SKU_LABEL: Record<string, string> = { SKU_BOOK_KHALIJI_STORIES: 'Digital Reader', SKU_LMS_SPOKEN_ARABIC: 'Spoken Arabic Course', SKU_BUNDLE_ALL_IN_ONE: 'Complete Learning Package', SKU_AIAS_TUTOR_PASS: 'AI Tutor Pass' };
export const SKU_PRICE: Record<string, number> = { SKU_BOOK_KHALIJI_STORIES: 499, SKU_LMS_SPOKEN_ARABIC: 1499, SKU_BUNDLE_ALL_IN_ONE: 1998 };
export const EXPECTED_PLATFORMS: Record<string, string[]> = { SKU_BOOK_KHALIJI_STORIES: ['BOOK_READER'], SKU_LMS_SPOKEN_ARABIC: ['LMS'], SKU_BUNDLE_ALL_IN_ONE: ['LMS', 'BOOK_READER'], SKU_AIAS_TUTOR_PASS: ['AIAS'] };
const PAID = new Set(['paid', 'provisioning', 'fulfilled', 'partially_provisioned', 'failed', 'refund_pending', 'refunded']);
const META_SOURCE = /facebook|^fb$|instagram|^ig$|meta|audience_network|messenger/i;

export const istDate = (iso: string | Date) => new Date(new Date(iso).getTime() + 330 * 60_000).toISOString().slice(0, 10);
export const istTime = (iso: string | Date) => new Date(new Date(iso).getTime() + 330 * 60_000).toISOString().slice(0, 16).replace('T', ' ') + ' IST';
export function istParts(now: Date) { const ist = new Date(now.getTime() + 330 * 60_000); return { date: ist.toISOString().slice(0, 10), minute: ist.getUTCHours() * 60 + ist.getUTCMinutes() }; }
export function addDays(d: string, k: number) { const t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + k); return t.toISOString().slice(0, 10); }
export const inr = (x: number) => `₹${(Math.round(x * 100) / 100).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;

export type Classified = RzpPayment & { classification: 'genuine' | 'duplicate' | 'owner_test' | 'failed' | 'not_captured' | 'other'; orderNumber: string | null; sku: string | null; metaTagged: boolean; channel: Channel; utmContent: string | null; consent: string | null };
export type FulfilmentRec = { orderNumber: string; sku: string; orderStatus: string; paidAt: string | null; platforms: Record<string, string>; emailDelivered: boolean | null; ok: boolean; issues: string[] };

export function isMetaTagged(o: Pick<OrderRec, 'attribution'>) {
  const a = o.attribution || {}; return META_SOURCE.test(a.utm_source || '') || Boolean(a.fbclid);
}

export type Channel = 'meta_paid' | 'meta_unconfirmed' | 'whatsapp' | 'other_tagged' | 'unknown';
/**
 * Where a sale came from, on recorded evidence only. A Facebook or Instagram visit counts as paid only when the link says so:
 * ordinary posts also carry fbclid. No evidence is 'unknown', never 'organic'.
 */
export function channelOf(o: Pick<OrderRec, 'attribution'>): Channel {
  const a = o.attribution || {};
  const paid = /^(paid|cpc|ppc|cpm|ads?)([_-].*)?$|paid[_-]?social/i.test(a.utm_medium || '');
  if (isMetaTagged(o) && paid) return 'meta_paid';
  if (a.lead_ref || /whatsapp|^wa$/i.test(a.utm_source || '')) return 'whatsapp';
  if (isMetaTagged(o)) return 'meta_unconfirmed';
  return a.utm_source ? 'other_tagged' : 'unknown';
}

/** Classify every Razorpay payment against storefront orders. First captured payment per order is the sale; later ones are duplicates. */
export function classifyPayments(rzp: RazorpayData, orders: OrdersData): Classified[] {
  if (!rzp.available) return [];
  const byRzpOrder = new Map<string, OrderRec>();
  if (orders.available) for (const o of orders.orders) if (o.razorpayOrderId) byRzpOrder.set(o.razorpayOrderId, o);
  const seen = new Set<string>();
  return [...rzp.payments].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((p) => {
    const o = p.orderId ? byRzpOrder.get(p.orderId) : undefined;
    const captured = p.status === 'captured' || p.status === 'refunded';
    let classification: Classified['classification'];
    if (!o) classification = p.status === 'failed' ? 'failed' : 'other';
    else if (o.ownerTest) classification = 'owner_test';
    else if (p.status === 'failed') classification = 'failed';
    else if (!captured) classification = 'not_captured';
    else if (seen.has(o.id)) classification = 'duplicate';
    else { classification = 'genuine'; seen.add(o.id); }
    return { ...p, classification, orderNumber: o?.orderNumber || null, sku: o?.sku || null, metaTagged: o ? isMetaTagged(o) : false, channel: o ? channelOf(o) : 'unknown', utmContent: o?.attribution?.utm_content || null, consent: o?.attribution?.consent || null };
  });
}

/** Entitlement + confirmation-email check for every genuine paid order. */
export function checkFulfilment(orders: OrdersData, now = new Date()): FulfilmentRec[] {
  if (!orders.available) return [];
  return orders.orders.filter((o) => !o.ownerTest && PAID.has(o.status) && o.status !== 'refunded').map((o) => {
    const expected = EXPECTED_PLATFORMS[o.sku] || [];
    const platforms: Record<string, string> = {}; const issues: string[] = [];
    for (const p of expected) {
      const item = o.items.find((i) => i.platform === p);
      platforms[p] = item ? item.status : 'missing';
      if (!item) issues.push(`${p} entitlement row missing`);
      else if (item.status === 'failed') issues.push(`${p} grant failed${item.lastError ? ` (${item.lastError})` : ''}`);
      else if (item.status !== 'granted' && item.status !== 'revoked') issues.push(`${p} ${item.status}`);
      else if (item.status === 'granted' && !item.grantedAt) issues.push(`${p} granted without timestamp`);
    }
    const ageMin = (now.getTime() - Date.parse(o.paidAt || o.createdAt)) / 60_000;
    const emailDelivered = o.emails?.delivered ? Boolean(o.emails.delivered.sent) : o.status === 'fulfilled' ? false : null;
    if (o.status === 'fulfilled' && emailDelivered === false) issues.push('access email not sent');
    if (['partially_provisioned', 'failed'].includes(o.status)) issues.push(`order status ${o.status}`);
    // Grants normally finish within seconds; allow 20 min for the hourly retry before alerting.
    const real = issues.filter((i) => !/pending|in_progress/.test(i) || ageMin > 20);
    return { orderNumber: o.orderNumber, sku: o.sku, orderStatus: o.status, paidAt: o.paidAt, platforms, emailDelivered, ok: real.length === 0, issues: real };
  });
}

const zero = (): Metrics => ({ spend: 0, impressions: 0, reach: 0, frequency: 0, cpm: 0, linkClicks: 0, ctr: 0, cpc: 0, lpv: 0, checkouts: 0, purchases: 0, purchaseValue: 0 });
/** Sums daily rows; ratios are recomputed from totals (reach/frequency are summed per day, so cumulative reach is an upper bound). */
export function sumMetrics(rows: Metrics[]): Metrics {
  const t = rows.reduce((a, r) => { a.spend += r.spend; a.impressions += r.impressions; a.reach += r.reach; a.linkClicks += r.linkClicks; a.lpv += r.lpv; a.checkouts += r.checkouts; a.purchases += r.purchases; a.purchaseValue += r.purchaseValue; return a; }, zero());
  t.cpm = t.impressions ? (t.spend / t.impressions) * 1000 : 0; t.ctr = t.impressions ? (t.linkClicks / t.impressions) * 100 : 0; t.cpc = t.linkClicks ? t.spend / t.linkClicks : 0; t.frequency = t.reach ? t.impressions / t.reach : 0;
  return t;
}

export type Inputs = { meta: MetaSnapshot; rzp: RazorpayData; orders: OrdersData; website: { up: boolean; detail: string } | null };

export function computeDay(date: string, inp: Inputs, env: Env, now = new Date()) {
  const { meta, rzp, orders } = inp;
  const pays = classifyPayments(rzp, orders);
  const genuine = pays.filter((p) => p.classification === 'genuine');
  const upTo = (iso: string) => istDate(iso) <= date; const on = (iso: string) => istDate(iso) === date;
  const genuineIds = new Set(genuine.map((p) => p.id));
  const refunds = rzp.available ? rzp.refunds.filter((r) => genuineIds.has(r.paymentId) && r.status !== 'failed') : [];
  const money = (filter: (iso: string) => boolean) => {
    const g = genuine.filter((p) => filter(p.createdAt));
    const gross = g.reduce((s, p) => s + p.amountInr, 0);
    const refunded = refunds.filter((r) => filter(r.createdAt)).reduce((s, r) => s + r.amountInr, 0);
    const fees = g.reduce((s, p) => s + (p.feeInr ?? p.amountInr * 0.02) + (p.taxInr ?? p.amountInr * 0.0036), 0);
    const feesEstimated = g.some((p) => p.feeInr === null);
    const bySku: Record<string, { orders: number; revenue: number }> = {};
    for (const p of g) { const k = p.sku || 'unknown'; (bySku[k] ||= { orders: 0, revenue: 0 }); bySku[k].orders++; bySku[k].revenue += p.amountInr; }
    const byChannel: Record<string, { orders: number; revenue: number }> = {};
    for (const p of g) { (byChannel[p.channel] ||= { orders: 0, revenue: 0 }); byChannel[p.channel].orders++; byChannel[p.channel].revenue += p.amountInr; }
    return { byChannel, orders: g.length, gross, refunded, net: gross - refunded, fees, feesEstimated, bySku, metaTagged: g.filter((p) => p.metaTagged).length, unattributed: g.filter((p) => !p.metaTagged).length,
      failed: pays.filter((p) => p.classification === 'failed' && filter(p.createdAt)).length, duplicates: pays.filter((p) => p.classification === 'duplicate' && filter(p.createdAt)).length,
      ownerTests: pays.filter((p) => p.classification === 'owner_test' && filter(p.createdAt)).length, other: pays.filter((p) => p.classification === 'other' && filter(p.createdAt)).length,
      consenting: g.filter((p) => p.consent === 'granted').length };
  };
  const sales = rzp.available ? { today: money(on), cum: money(upTo) } : null;

  let ads: null | { today: Metrics; cum: Metrics; perAd: { id: string; name: string; status: string; issues: string[]; today: Metrics; cum: Metrics }[]; accountToday: number; accountCum: number; last3: number } = null;
  if (meta.available) {
    const rows = meta.adDays.filter((r) => r.date <= date);
    const perAd = meta.ads.map((a) => ({ id: a.id, name: a.name, status: a.status, issues: a.issues, today: sumMetrics(rows.filter((r) => r.adId === a.id && r.date === date)), cum: sumMetrics(rows.filter((r) => r.adId === a.id)) }));
    const days = [...new Set(rows.map((r) => r.date))].sort().slice(-3);
    const last3 = days.length ? sumMetrics(rows.filter((r) => days.includes(r.date))).spend / days.length : 0;
    ads = { today: sumMetrics(rows.filter((r) => r.date === date)), cum: sumMetrics(rows), perAd,
      accountToday: meta.accountDays.filter((d) => d.date === date).reduce((s, d) => s + d.spend, 0), accountCum: meta.accountDays.filter((d) => d.date <= date).reduce((s, d) => s + d.spend, 0), last3 };
  }

  // Balance: API value if Meta exposes it; otherwise a labelled estimate from known funding minus account spend incl. GST.
  let balance: { inr: number; source: 'api' | 'estimate'; text: string } | null = null;
  if (meta.available && meta.account.balanceInr !== null) balance = { inr: meta.account.balanceInr, source: 'api', text: meta.account.balanceText || inr(meta.account.balanceInr) };
  else if (ads) { const funded = Number(env.META_PREPAID_FUNDED_INR || 3593.4); const est = funded - ads.accountCum * (1 + GST); balance = { inr: est, source: 'estimate', text: `${inr(est)} (estimate: ${inr(funded)} funded − ${inr(ads.accountCum)} spend incl. GST; API does not expose balance)` }; }
  const runwayDays = balance && ads && ads.last3 > 0 ? balance.inr / (ads.last3 * (1 + GST)) : null;

  const fulfilment = checkFulfilment(orders, now);
  const cumSpend = ads?.cum.spend ?? null;
  const metrics = {
    adCostInclGst: cumSpend !== null ? cumSpend * (1 + GST) : null,
    roas: ads && ads.cum.spend > 0 ? ads.cum.purchaseValue / ads.cum.spend : null,
    blended: ads && sales && ads.cum.spend > 0 ? sales.cum.net / ads.cum.spend : null,
    cpaMeta: ads && ads.cum.purchases > 0 ? ads.cum.spend / ads.cum.purchases : null,
    cpaBlended: ads && sales && sales.cum.orders > 0 ? ads.cum.spend / sales.cum.orders : null,
    variableCost: sales ? Object.entries(sales.cum.bySku).reduce((s, [sku, v]) => s + v.orders * Number(JSON.parse(env.COMMERCIAL_VARIABLE_COST_JSON || '{}')[sku] || 0), 0) : null,
    contribution: null as number | null
  };
  if (sales && metrics.adCostInclGst !== null) metrics.contribution = sales.cum.net - metrics.adCostInclGst - sales.cum.fees - (metrics.variableCost || 0);
  return { date, pays, sales, ads, balance, runwayDays, fulfilment, metrics };
}

export type Day = ReturnType<typeof computeDay>;
export type Alert = { key: string; severity: 'RED' | 'AMBER' | 'INFO'; text: string; once?: boolean };

export function detectAlerts(d: Day, inp: Inputs, now = new Date()): Alert[] {
  const out: Alert[] = []; const add = (key: string, severity: Alert['severity'], text: string, once = false) => out.push({ key, severity, text, once });
  const { meta, rzp, orders } = inp;
  for (const [name, s] of [['Meta Marketing API', meta], ['Razorpay API', rzp], ['Order database', orders]] as const) {
    if (!s.available) add(`source:${name}`, (s as any).authFailure ? 'RED' : 'AMBER', `${name} unavailable${(s as any).authFailure ? ' (authentication/permission failure)' : ''}: ${(s as any).reason}`);
  }
  if (inp.website && !inp.website.up) add('website_down', 'RED', `Website check failed: ${inp.website.detail}`);
  const sinceLaunchH = (now.getTime() - Date.parse(LAUNCH_AT)) / 3_600_000;
  if (meta.available && d.ads) {
    if (!/ACTIVE/.test(meta.campaign.status)) add(`campaign_status:${meta.campaign.status}`, 'RED', `Campaign delivery status ${meta.campaign.status}`);
    for (const a of d.ads.perAd) {
      if (/DISAPPROVED|WITH_ISSUES|ERROR/.test(a.status) || a.issues.length) add(`ad:${a.id}:${a.status}`, 'RED', `${a.name}: ${a.status}${a.issues.length ? ` — ${a.issues.join('; ')}` : ''}`);
    }
    if (meta.account.status !== null && meta.account.status !== 1) add(`account_status:${meta.account.status}`, 'RED', `Ad account status ${meta.account.status} (1 = active), disable reason ${meta.account.disableReason}`);
    const { minute } = istParts(now);
    if (/ACTIVE/.test(meta.campaign.status) && minute >= 13 * 60 && d.ads.today.impressions === 0 && d.date === istParts(now).date) add('no_delivery_today', 'RED', 'Campaign is ACTIVE but has 0 impressions today after 1 PM IST');
    if (d.ads.accountToday > TARGETS.dailyCap) add('spend_above_cap', 'RED', `Today's account spend ${inr(d.ads.accountToday)} is above the expected maximum ${inr(TARGETS.dailyCap)}`);
    if (d.ads.accountCum - d.ads.cum.spend > 1) add('spend_outside_campaign', 'RED', `Spend outside campaign 120256131162340063: ${inr(d.ads.accountCum - d.ads.cum.spend)}`);
    if (d.ads.cum.spend >= TARGETS.testAllocation) add('test_allocation_reached', 'AMBER', `Cumulative media spend ${inr(d.ads.cum.spend)} has reached the ₹3,000 test allocation`, true);
    if (d.balance && d.balance.inr < TARGETS.lowBalance) add('low_balance', 'RED', `Prepaid balance low: ${d.balance.text}`);
    if (d.ads.cum.spend >= 1000 && d.ads.cum.purchases === 0) add('no_purchases_1000', 'AMBER', `${inr(d.ads.cum.spend)} spent with no Meta-attributed purchase`, true);
    if (d.metrics.cpaMeta !== null && d.ads.cum.spend >= 1500 && d.metrics.cpaMeta > TARGETS.cpaMax) add('cpa_above_target', 'AMBER', `Meta CPA ${inr(d.metrics.cpaMeta)} is above the ₹800 maximum after ${inr(d.ads.cum.spend)}`);
    if (sinceLaunchH >= 72 && d.metrics.roas !== null && d.ads.cum.spend >= 1500 && d.metrics.roas < 1.5) add('poor_roas', 'AMBER', `ROAS ${d.metrics.roas.toFixed(2)}x after ${inr(d.ads.cum.spend)} (target 3x)`);
    if (d.sales) {
      if (d.ads.cum.purchases > d.sales.cum.consenting + 0.5) add('duplicate_purchase_events', 'AMBER', `Meta reports ${d.ads.cum.purchases} purchases but only ${d.sales.cum.consenting} genuine consenting orders exist — possible duplicate Purchase events`);
      const gap = Math.abs(d.ads.cum.purchases - d.sales.cum.metaTagged);
      if (gap >= 2 && gap > 0.5 * Math.max(d.ads.cum.purchases, d.sales.cum.metaTagged)) add('attribution_gap', 'AMBER', `Attribution gap: Meta ${d.ads.cum.purchases} purchases vs ${d.sales.cum.metaTagged} Meta-tagged orders (differences are expected; large gaps need a tracking check)`);
    }
  }
  if (d.sales) {
    if (d.sales.today.failed >= 3) add('payment_failures', 'AMBER', `${d.sales.today.failed} failed Razorpay payments today`);
    if (d.sales.today.duplicates > 0) add('duplicate_payments', 'RED', `${d.sales.today.duplicates} duplicate captured payment(s) today — refund review needed (no refund issued automatically)`);
    const first = d.pays.find((p) => p.classification === 'genuine');
    if (first) add('first_genuine_sale', 'INFO', `First genuine paying customer: order ${first.orderNumber}, ${SKU_LABEL[first.sku || ''] || first.sku}, ${inr(first.amountInr)}, ${istTime(first.createdAt)}, ${first.metaTagged ? `Meta-tagged (${first.utmContent || 'no utm_content'})` : 'organic/unattributed'}, consent ${first.consent || 'not recorded'}`, true);
  }
  for (const f of d.fulfilment) if (!f.ok) add(`fulfilment:${f.orderNumber}:${f.issues.join('|').slice(0, 60)}`, 'RED', `Order ${f.orderNumber} (${SKU_LABEL[f.sku] || f.sku}): ${f.issues.join('; ')}`);
  // Paid in Razorpay but not recorded as paid in the storefront after 90 minutes (hourly reconciliation should have caught it).
  if (orders.available) for (const p of d.pays.filter((x) => x.classification === 'genuine')) {
    const o = orders.orders.find((x) => x.orderNumber === p.orderNumber);
    if (o && !PAID.has(o.status) && now.getTime() - Date.parse(p.createdAt) > 90 * 60_000) add(`unrecorded_payment:${p.id}`, 'RED', `Razorpay payment captured for ${o.orderNumber} but order is still ${o.status}`);
  }
  return out;
}

const fmtM = (m: Metrics) => `spend ${inr(m.spend)}, impr ${m.impressions.toLocaleString('en-IN')}, reach ${m.reach.toLocaleString('en-IN')}, freq ${m.frequency.toFixed(2)}, CPM ${inr(m.cpm)}, link clicks ${m.linkClicks}, CTR ${m.ctr.toFixed(2)}%, CPC ${m.linkClicks ? inr(m.cpc) : '–'}, LPV ${m.lpv}, checkouts ${m.checkouts}, purchases ${m.purchases}, purchase value ${inr(m.purchaseValue)}, cost/purchase ${m.purchases ? inr(m.spend / m.purchases) : '–'}`;

export function buildReport(d: Day, inp: Inputs, alerts: Alert[], now = new Date(), extra: { recovered?: string[]; health?: string } = {}) {
  const U = 'unavailable';
  const red = alerts.some((a) => a.severity === 'RED'); const amber = alerts.some((a) => a.severity === 'AMBER');
  const status = red ? 'RED' : amber ? 'AMBER' : 'GREEN';
  const s = d.sales; const a = d.ads;
  const within72 = now.getTime() < Date.parse(LAUNCH_AT) + 72 * 3_600_000;
  const recs: string[] = [];
  if (red) recs.push('Investigate the RED items above today.');
  if (within72) recs.push('Learning phase (until 6 Dec 15:43 IST): no optimisation changes unless delivery, payment or tracking is broken.');
  else if (d.metrics.roas !== null && d.metrics.roas < TARGETS.roas && a && a.cum.spend >= 1500) recs.push('ROAS below 3x with sufficient spend — review A1 vs A2 and the landing page with the owner before any change.');
  if (!recs.length) recs.push('Continue monitoring; no change recommended.');
  const adLine = (prefix: string) => { if (!a) return U; const x = a.perAd.find((r) => r.name.startsWith(prefix)); return x ? `${x.status}. Today: ${fmtM(x.today)}. Cumulative: ${fmtM(x.cum)}` : 'not found in campaign'; };
  const sku = s ? Object.entries(s.cum.bySku).map(([k, v]) => `${SKU_LABEL[k] || k} ${v.orders} (${inr(v.revenue)})`).join('; ') || 'none' : U;
  const ful = d.fulfilment.length ? d.fulfilment.map((f) => `${f.orderNumber}: ${f.ok ? 'OK' : 'PROBLEM'} — ${Object.entries(f.platforms).map(([p, st]) => `${p} ${st}`).join(', ')}, email ${f.emailDelivered === null ? 'pending' : f.emailDelivered ? 'sent' : 'NOT sent'}${f.issues.length ? ` (${f.issues.join('; ')})` : ''}`).join('\n  ') : inp.orders.available ? 'no genuine paid orders yet' : U;
  const disc: string[] = [];
  if (a && s) disc.push(`Meta-attributed purchases ${a.cum.purchases} (value ${inr(a.cum.purchaseValue)}) vs actual genuine orders ${s.cum.orders} (${s.cum.metaTagged} Meta-tagged, ${s.cum.unattributed} organic/unattributed)`);
  if (s) disc.push(`failed payments ${s.cum.failed}, refunds ${inr(s.cum.refunded)}, duplicates ${s.cum.duplicates}, owner tests excluded ${s.cum.ownerTests}, non-storefront payments ignored ${s.cum.other}`);
  const lines = [
    'PEREGRINE ACADEMY — DAILY COMMERCIAL REPORT',
    `Date and reporting period: ${d.date} (IST), launch ${LAUNCH_DATE} 15:43 IST → ${istTime(now)}`,
    `Campaign delivery status: ${inp.meta.available ? `campaign ${inp.meta.campaign.status}; ${inp.meta.ads.map((x) => `${x.name.split(' ')[0]} ${x.status}`).join(', ')}` : U}`,
    `Today's advertising expenditure: ${a ? `${inr(a.today.spend)} media + GST = ${inr(a.today.spend * (1 + GST))}` : U}`,
    `Cumulative advertising expenditure: ${a ? `${inr(a.cum.spend)} media + GST = ${inr(a.cum.spend * (1 + GST))}` : U}`,
    `Today's genuine paid orders: ${s ? s.today.orders : U}`,
    `Cumulative genuine paid orders: ${s ? s.cum.orders : U}`,
    `Product-wise sales: ${sku}`,
    `Actual sales revenue: ${s ? `today ${inr(s.today.net)}; cumulative gross ${inr(s.cum.gross)}, refunds ${inr(s.cum.refunded)}, net collected ${inr(s.cum.net)}` : U}`,
    `Meta-attributed revenue: ${a ? inr(a.cum.purchaseValue) : U}`,
    `CPA: ${a ? (a.cum.purchases ? `${inr(d.metrics.cpaMeta!)} per Meta-attributed purchase` : 'no Meta-attributed purchase yet') : U}${d.metrics.cpaBlended !== null ? `; blended ${inr(d.metrics.cpaBlended)} per genuine order` : ''} (targets: Reader ₹250, Course ₹600, Package ₹600–800)`,
    `ROAS: ${d.metrics.roas !== null ? `${d.metrics.roas.toFixed(2)}x Meta-attributed` : a ? 'no spend yet' : U}; blended revenue-to-ad-spend ${d.metrics.blended !== null ? `${d.metrics.blended.toFixed(2)}x` : a && s ? 'no spend yet' : U} (target 3x)`,
    `Estimated contribution (not net profit): ${d.metrics.contribution !== null ? `${inr(d.metrics.contribution)} = net ${inr(s!.cum.net)} − ads incl. GST ${inr(d.metrics.adCostInclGst!)} − Razorpay fees ${inr(s!.cum.fees)}${s!.cum.feesEstimated ? ' (partly estimated)' : ''} − variable costs ${inr(d.metrics.variableCost || 0)}` : U}`,
    `Remaining prepaid balance: ${d.balance ? d.balance.text : U}`,
    `Estimated advertising runway: ${d.runwayDays !== null ? `${d.runwayDays.toFixed(1)} days at the last-3-day spend rate` : U}`,
    `A1 performance: ${adLine('A1')}`,
    `A2 performance: ${adLine('A2')}`,
    `Customer fulfilment status: ${ful}`,
    `Tracking discrepancies: ${disc.join('; ') || U}`,
    `Technical or commercial risks: ${alerts.filter((x) => x.severity !== 'INFO').map((x) => `[${x.severity}] ${x.text}`).join(' | ') || 'none detected'}`,
    `Recommended actions: ${recs.join(' ')}`,
    ...(extra.recovered?.length ? [`Recovered missed periods: ${extra.recovered.join(', ')}`] : []),
    ...(extra.health ? [`Monitoring health: ${extra.health}`] : []),
    `Overall status: ${status}`
  ];
  const summary = { date: d.date, status, generatedAt: now.toISOString(),
    sources: { meta: inp.meta.available, razorpay: inp.rzp.available, orders: inp.orders.available, website: inp.website?.up ?? null },
    spendToday: a?.today.spend ?? null, spendCum: a?.cum.spend ?? null, ordersToday: s?.today.orders ?? null, ordersCum: s?.cum.orders ?? null,
    netToday: s?.today.net ?? null, netCum: s?.cum.net ?? null, grossCum: s?.cum.gross ?? null, refundedCum: s?.cum.refunded ?? null, metaRevenueCum: a?.cum.purchaseValue ?? null,
    roas: d.metrics.roas, blended: d.metrics.blended, cpaMeta: d.metrics.cpaMeta, cpaBlended: d.metrics.cpaBlended, contribution: d.metrics.contribution,
    balance: d.balance, runwayDays: d.runwayDays, bySku: s?.cum.bySku ?? null, byChannel: s?.cum.byChannel ?? null,
    funnel: a ? { impressions: a.cum.impressions, linkClicks: a.cum.linkClicks, lpv: a.cum.lpv, checkouts: a.cum.checkouts, metaPurchases: a.cum.purchases, genuineOrders: s?.cum.orders ?? null } : null,
    perAd: a?.perAd.map((x) => ({ name: x.name, status: x.status, today: x.today, cum: x.cum })) ?? null,
    fulfilment: d.fulfilment.map((f) => ({ orderNumber: f.orderNumber, sku: f.sku, ok: f.ok, issues: f.issues })),
    alerts: alerts.map((x) => ({ severity: x.severity, text: x.text })) };
  return { status, text: lines.join('\n'), summary };
}
