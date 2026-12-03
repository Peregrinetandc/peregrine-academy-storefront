/**
 * Read-only data sources for commercial monitoring. Every call is a GET; no source can change ads,
 * payments or orders. Credentials come from server-side environment variables and are never logged,
 * returned or placed in URLs (Meta: Authorization header; Razorpay: Basic auth header).
 */

export type Fetch = typeof fetch;
export type Env = Record<string, string | undefined>;
export type Unavailable = { available: false; reason: string; authFailure?: boolean };

export const LAUNCH_DATE = '2026-12-03';
export const LAUNCH_AT = '2026-12-03T10:13:00Z'; // 15:43 IST publish
export const AD_ACCOUNT = 'act_1542636390610915';
export const CAMPAIGN_ID = '120256131162340063';
export const STOREFRONT_URL = 'https://peregrineacademy.in';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const scrub = (s: string) => s.replace(/(access_token|key|secret|token)=[^&\s]+/gi, '$1=***').slice(0, 160);

/** GET JSON with bounded retries for rate limits / transient errors. Total wait stays < 6 s (function limit 30 s). */
export async function getJson(url: string, headers: Record<string, string>, fetchFn: Fetch, label: string, retries = 2): Promise<any> {
  let last = '';
  for (let attempt = 0; attempt <= retries; attempt++) {
    let res: Response;
    try {
      res = await fetchFn(url, { method: 'GET', headers, signal: AbortSignal.timeout(12_000) });
    } catch (e: any) {
      last = `${label} network ${e?.name || 'error'}`;
      if (attempt < retries) { await sleep(1000 * (attempt + 1)); continue; }
      throw Object.assign(new Error(last), { auth: false });
    }
    const body: any = await res.json().catch(() => ({}));
    if (res.ok) return body;
    const code = Number(body?.error?.code);
    const rateLimited = res.status === 429 || [4, 17, 32, 613, 80000, 80003, 80004].includes(code);
    const auth = res.status === 401 || [102, 190, 200, 10, 270, 272].includes(code) || (res.status === 403 && !rateLimited);
    last = `${label} HTTP ${res.status}${code ? ` code ${code}` : ''} ${scrub(String(body?.error?.message || body?.error?.description || ''))}`.trim();
    if ((rateLimited || res.status >= 500) && attempt < retries) { await sleep(rateLimited ? 2500 : 1000 * (attempt + 1)); continue; }
    throw Object.assign(new Error(last), { auth });
  }
  throw new Error(last);
}

const n = (v: any) => (v === undefined || v === null || v === '' ? 0 : Number(v));
function action(list: any[] | undefined, types: string[]) {
  if (!Array.isArray(list)) return 0;
  for (const t of types) { const a = list.find((x) => x.action_type === t); if (a) return n(a.value); }
  return 0;
}
const PURCHASE = ['offsite_conversion.fb_pixel_purchase', 'purchase', 'omni_purchase'];

export type Metrics = { spend: number; impressions: number; reach: number; frequency: number; cpm: number; linkClicks: number; ctr: number; cpc: number; lpv: number; checkouts: number; purchases: number; purchaseValue: number };
export type AdDay = Metrics & { date: string; adId: string; adName: string };
export type AdInfo = { id: string; name: string; status: string; issues: string[] };
export type MetaSnapshot = {
  available: true;
  campaign: { status: string; dailyBudget: number | null };
  ads: AdInfo[];
  adDays: AdDay[];            // per ad per IST day since launch
  accountDays: { date: string; spend: number }[]; // whole ad account, to catch spend outside this campaign
  account: { status: number | null; disableReason: number | null; balanceText: string | null; balanceInr: number | null; amountSpentInr: number | null };
} | Unavailable;

export function toMetrics(i: any): Metrics {
  return {
    spend: n(i.spend), impressions: n(i.impressions), reach: n(i.reach), frequency: n(i.frequency), cpm: n(i.cpm),
    linkClicks: n(i.inline_link_clicks), ctr: n(i.inline_link_click_ctr), cpc: n(i.cost_per_inline_link_click),
    lpv: action(i.actions, ['landing_page_view', 'omni_landing_page_view']),
    checkouts: action(i.actions, ['offsite_conversion.fb_pixel_initiate_checkout', 'initiate_checkout', 'omni_initiated_checkout']),
    purchases: action(i.actions, PURCHASE), purchaseValue: action(i.action_values, PURCHASE)
  };
}

async function graphAll(path: string, params: Record<string, string>, token: string, fetchFn: Fetch, version: string) {
  const headers = { Authorization: `Bearer ${token}` };
  let url: string | null = `https://graph.facebook.com/${version}/${path}?${new URLSearchParams(params)}`;
  const out: any[] = []; let first: any = null;
  for (let page = 0; url && page < 10; page++) {
    const body = await getJson(url, headers, fetchFn, 'Meta');
    if (!first) first = body;
    if (Array.isArray(body.data)) out.push(...body.data); else return body;
    const next: string | undefined = body.paging?.next;
    url = next ? next.replace(/([?&])access_token=[^&]*&?/, '$1') : null; // token stays in the header only
  }
  return { data: out };
}

/** Meta Marketing API, read-only. Token: META_ADS_READ_TOKEN (preferred) or the existing CAPI token. */
export async function fetchMeta(env: Env, until: string, fetchFn: Fetch = fetch): Promise<MetaSnapshot> {
  const token = env.META_ADS_READ_TOKEN || env.META_CAPI_ACCESS_TOKEN;
  if (!token) return { available: false, reason: 'no Meta reporting token configured' };
  const v = env.META_GRAPH_API_VERSION || 'v25.0';
  const timeRange = JSON.stringify({ since: LAUNCH_DATE, until });
  const fields = 'ad_id,ad_name,date_start,spend,impressions,reach,frequency,cpm,inline_link_clicks,inline_link_click_ctr,cost_per_inline_link_click,actions,action_values';
  try {
    const [camp, ads, ins, acctIns, acct] = await Promise.all([
      graphAll(CAMPAIGN_ID, { fields: 'effective_status,daily_budget' }, token, fetchFn, v),
      graphAll(`${CAMPAIGN_ID}/ads`, { fields: 'id,name,effective_status,issues_info,ad_review_feedback', limit: '50' }, token, fetchFn, v),
      graphAll(`${CAMPAIGN_ID}/insights`, { level: 'ad', fields, time_range: timeRange, time_increment: '1', limit: '200' }, token, fetchFn, v),
      graphAll(`${AD_ACCOUNT}/insights`, { level: 'account', fields: 'spend,date_start', time_range: timeRange, time_increment: '1', limit: '200' }, token, fetchFn, v),
      graphAll(AD_ACCOUNT, { fields: 'account_status,disable_reason,funding_source_details,amount_spent,currency' }, token, fetchFn, v)
    ]);
    const fsd = acct?.funding_source_details;
    const balanceText: string | null = fsd?.display_string ? String(fsd.display_string) : null;
    const m = balanceText && /balance/i.test(balanceText) ? balanceText.replace(/,/g, '').match(/(\d+(?:\.\d+)?)/) : null;
    return {
      available: true,
      campaign: { status: camp?.effective_status || 'unknown', dailyBudget: camp?.daily_budget ? n(camp.daily_budget) / 100 : null },
      ads: (ads.data || []).map((a: any) => ({
        id: a.id, name: a.name, status: a.effective_status || 'unknown',
        issues: [...Object.keys(a.ad_review_feedback?.global || {}), ...((a.issues_info || []).map((x: any) => x.error_summary || x.error_message).filter(Boolean))]
      })),
      adDays: (ins.data || []).map((i: any) => ({ date: i.date_start, adId: i.ad_id, adName: i.ad_name, ...toMetrics(i) })),
      accountDays: (acctIns.data || []).map((i: any) => ({ date: i.date_start, spend: n(i.spend) })),
      account: { status: acct ? n(acct.account_status) : null, disableReason: acct ? n(acct.disable_reason) : null, balanceText, balanceInr: m ? Number(m[1]) : null, amountSpentInr: acct?.amount_spent != null ? n(acct.amount_spent) / 100 : null }
    };
  } catch (e: any) {
    let reason = scrub(String(e?.message || 'Meta request failed'));
    if (e?.auth) reason += await describeToken(token, v, fetchFn); // scope names only, never the token
    return { available: false, reason, authFailure: Boolean(e?.auth) };
  }
}

/** On a permission error: which identity and scopes the token carries (non-secret), to pinpoint the missing grant. */
async function describeToken(token: string, v: string, fetchFn: Fetch): Promise<string> {
  try {
    const headers = { Authorization: `Bearer ${token}` };
    const [me, perms] = await Promise.all([
      getJson(`https://graph.facebook.com/${v}/me?fields=id,name`, headers, fetchFn, 'Meta', 0).catch(() => null),
      getJson(`https://graph.facebook.com/${v}/me/permissions`, headers, fetchFn, 'Meta', 0).catch(() => null)
    ]);
    const scopes = Array.isArray(perms?.data) ? perms.data.map((p: any) => `${p.permission}${p.status === 'granted' ? '' : `(${p.status})`}`).join(',') : 'unknown';
    return ` [token identity ${me?.id || 'unknown'}; scopes: ${scopes || 'none'}]`;
  } catch { return ''; }
}

export type RzpPayment = { id: string; orderId: string | null; status: string; method: string | null; amountInr: number; feeInr: number | null; taxInr: number | null; createdAt: string; amountRefundedInr: number; errorReason: string | null };
export type RzpRefund = { id: string; paymentId: string; amountInr: number; status: string; createdAt: string };
export type RazorpayData = { available: true; payments: RzpPayment[]; refunds: RzpRefund[] } | Unavailable;

/** Razorpay Payments + Refunds listing (GET only). Razorpay keys are not scope-restricted, so this runs only server-side. */
export async function fetchRazorpay(env: Env, fromIso: string, toIso: string, fetchFn: Fetch = fetch): Promise<RazorpayData> {
  const id = env.RAZORPAY_KEY_ID || env.NEXT_PUBLIC_RAZORPAY_KEY_ID; const secret = env.RAZORPAY_KEY_SECRET;
  if (!id || !secret) return { available: false, reason: 'Razorpay keys not configured' };
  const headers = { Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}` };
  const from = Math.floor(Date.parse(fromIso) / 1000); const to = Math.floor(Date.parse(toIso) / 1000);
  const list = async (entity: 'payments' | 'refunds') => {
    const items: any[] = [];
    for (let skip = 0; skip < 2000; skip += 100) {
      const body = await getJson(`https://api.razorpay.com/v1/${entity}?from=${from}&to=${to}&count=100&skip=${skip}`, headers, fetchFn, 'Razorpay');
      const page = Array.isArray(body.items) ? body.items : [];
      items.push(...page); if (page.length < 100) break;
    }
    return items;
  };
  try {
    const [payments, refunds] = await Promise.all([list('payments'), list('refunds')]);
    const iso = (s: number) => new Date(s * 1000).toISOString();
    return {
      available: true,
      payments: payments.map((p) => ({ id: p.id, orderId: p.order_id || null, status: p.status, method: p.method || null, amountInr: n(p.amount) / 100, feeInr: typeof p.fee === 'number' ? p.fee / 100 : null, taxInr: typeof p.tax === 'number' ? p.tax / 100 : null, createdAt: iso(p.created_at), amountRefundedInr: n(p.amount_refunded) / 100, errorReason: p.error_reason || p.error_code || null })),
      refunds: refunds.map((r) => ({ id: r.id, paymentId: r.payment_id, amountInr: n(r.amount) / 100, status: r.status, createdAt: iso(r.created_at) }))
    };
  } catch (e: any) {
    return { available: false, reason: scrub(String(e?.message || 'Razorpay request failed')), authFailure: Boolean(e?.auth) };
  }
}

export type OrderRec = { id: string; orderNumber: string; sku: string; amountInr: number; status: string; razorpayOrderId: string | null; razorpayPaymentId: string | null; createdAt: string; paidAt: string | null; provisionedAt: string | null; ownerTest: boolean; attribution: Record<string, string>; emails: Record<string, any>; items: { sku: string; platform: string; status: string; grantedAt: string | null; hasClaim: boolean; lastError: string | null }[] };
export type OrdersData = { available: true; orders: OrderRec[] } | Unavailable;

/** Storefront orders (and per-product entitlement rows) since launch. Customer contact fields are never selected. */
export async function fetchOrders(env: Env, fetchFn: Fetch = fetch): Promise<OrdersData> {
  const url = (env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/+$/, ''); const key = env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SECRET_KEY;
  if (!url || !key) return { available: false, reason: 'database not configured' };
  const since = new Date(Date.parse(LAUNCH_AT) - 6 * 3600_000).toISOString();
  const select = 'id,order_number,sku,amount_inr,status,razorpay_order_id,razorpay_payment_id,created_at,payment_verified_at,provisioned_at,metadata,storefront_order_items(sku,target_platform,provisioning_status,access_granted_at,claim_url,last_error)';
  try {
    const rows: any[] = await getJson(`${url}/rest/v1/storefront_orders?select=${select}&created_at=gte.${encodeURIComponent(since)}&status=neq.draft&order=created_at.asc&limit=5000`, { apikey: key, Authorization: `Bearer ${key}` }, fetchFn, 'Database', 1);
    return {
      available: true,
      orders: rows.map((o) => {
        const md = o.metadata || {};
        return {
          id: o.id, orderNumber: o.order_number, sku: o.sku, amountInr: n(o.amount_inr), status: o.status,
          razorpayOrderId: o.razorpay_order_id, razorpayPaymentId: o.razorpay_payment_id, createdAt: o.created_at, paidAt: o.payment_verified_at, provisionedAt: o.provisioned_at,
          ownerTest: Boolean(md.ownerUat) || /^PRGN-UAT-/i.test(o.order_number || '') || md.paymentMode === 'test',
          attribution: md.attribution || {}, emails: md.emails || {},
          items: (o.storefront_order_items || []).map((i: any) => ({ sku: i.sku, platform: i.target_platform, status: i.provisioning_status, grantedAt: i.access_granted_at, hasClaim: Boolean(i.claim_url), lastError: i.last_error ? String(i.last_error).slice(0, 120) : null }))
        };
      })
    };
  } catch (e: any) {
    return { available: false, reason: scrub(String(e?.message || 'database request failed')) };
  }
}

/** Public storefront availability (homepage + status API). */
export async function checkWebsite(fetchFn: Fetch = fetch): Promise<{ up: boolean; detail: string }> {
  const probe = async (path: string) => {
    try { const r = await fetchFn(`${STOREFRONT_URL}${path}`, { method: 'GET', signal: AbortSignal.timeout(10_000) }); return r.status; } catch { return 0; }
  };
  const [home, status] = await Promise.all([probe('/'), probe('/api/storefront/status')]);
  return { up: home === 200 && status === 200, detail: `home ${home || 'no response'}, status API ${status || 'no response'}` };
}
