/**
 * Commercial monitor orchestration (Netlify Scheduled Function, hourly at :22 UTC = :52 IST).
 * 1. Claims the hour's run slot (duplicate-execution guard) and checks for failed/missed earlier runs.
 * 2. Reads Meta, Razorpay, orders/entitlements and website status in parallel (read-only).
 * 3. Stores ad, account, payment, refund and fulfilment history idempotently.
 * 4. Back-fills daily summaries for missed IST dates; sends new alerts once; emails the daily report
 *    once per IST date at/after 19:52 IST (a failed send retries next hour).
 * If the monitoring tables are missing, it still alerts and reports (Resend idempotency keys prevent duplicates).
 */
import { sendEmail } from '../email.ts';
import { fetchMeta, fetchOrders, fetchRazorpay, LAUNCH_AT, LAUNCH_DATE, type Env, type Fetch } from './sources.ts';
import { addDays, buildReport, computeDay, detectAlerts, istParts, istTime, type Alert, type Inputs } from './analysis.ts';

export const REPORT_MINUTE_IST = 19 * 60 + 52;

class Store {
  private env: Env; private fetchFn: Fetch;
  constructor(env: Env, fetchFn: Fetch) { this.env = env; this.fetchFn = fetchFn; }
  private base() { return (this.env.SUPABASE_URL || this.env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/+$/, ''); }
  async req(path: string, init: { method: string; body?: unknown; prefer?: string }) {
    const key = this.env.SUPABASE_SERVICE_ROLE_KEY || this.env.SUPABASE_SECRET_KEY || '';
    const res = await this.fetchFn(`${this.base()}/rest/v1/${path}`, {
      method: init.method, body: init.body === undefined ? undefined : JSON.stringify(init.body),
      headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...(init.prefer ? { Prefer: init.prefer } : {}) },
      signal: AbortSignal.timeout(10_000)
    });
    if (!res.ok) { const b: any = await res.json().catch(() => ({})); throw Object.assign(new Error(`db ${path.split('?')[0]} HTTP ${res.status} ${b?.code || ''}`), { status: res.status, code: b?.code }); }
    return res.status === 204 || res.status === 201 && init.prefer?.includes('return=minimal') ? null : res.json().catch(() => null);
  }
  upsert(table: string, rows: unknown[], onConflict: string) {
    if (!rows.length) return Promise.resolve(null);
    return this.req(`${table}?on_conflict=${onConflict}`, { method: 'POST', body: rows, prefer: 'resolution=merge-duplicates,return=minimal' });
  }
  /** Insert-if-absent; true only for the caller that created the row. */
  async claim(table: string, row: Record<string, unknown>, onConflict: string) {
    const r = await this.req(`${table}?on_conflict=${onConflict}`, { method: 'POST', body: row, prefer: 'resolution=ignore-duplicates,return=representation' });
    return Array.isArray(r) && r.length > 0;
  }
}

const isMissingTable = (e: any) => e?.status === 404 || e?.code === 'PGRST205' || e?.code === '42P01';

export type RunOptions = { trigger?: 'schedule' | 'manual'; previewEmail?: boolean };

export async function runCommercialMonitor(env: Env = process.env as Env, now = new Date(), fetchFn: Fetch = fetch, opts: RunOptions = {}) {
  const to = env.REPORT_EMAIL || 'peregrine.ptc@gmail.com';
  const store = new Store(env, fetchFn);
  const { date: today, minute } = istParts(now);
  const slot = opts.trigger === 'manual' ? `manual-${now.toISOString()}` : now.toISOString().slice(0, 13);
  const out: any = { today, slot, storage: true, sent: false, alerts: [] as string[], backfilled: [] as string[], skipped: false };
  const health: string[] = [];

  // 1. Duplicate-execution guard + missed/failed run detection.
  let runs: any[] = [];
  try {
    if (!(await store.claim('commercial_runs', { run_slot: slot, trigger: opts.trigger || 'schedule', started_at: now.toISOString() }, 'run_slot'))) { out.skipped = true; return out; }
    runs = (await store.req(`commercial_runs?select=run_slot,started_at,status,finished_at&order=started_at.desc&limit=48`, { method: 'GET' })) || [];
  } catch (e) {
    if (!isMissingTable(e)) throw e;
    out.storage = false; health.push('monitoring tables not installed (history not being stored)');
  }
  const earlier = runs.filter((r) => r.run_slot !== slot);
  const lastOk = earlier.find((r) => r.status === 'ok' || r.status === 'partial');
  const stuck = earlier.filter((r) => (r.status === 'running' && now.getTime() - Date.parse(r.started_at) > 30 * 60_000) || r.status === 'failed');
  const monitorAlerts: Alert[] = [];
  if (stuck.length && Date.parse(stuck[0].started_at) > now.getTime() - 26 * 3_600_000) monitorAlerts.push({ key: `monitor_run_failed:${stuck[0].run_slot}`, severity: 'AMBER', text: `Scheduled monitoring run ${stuck[0].run_slot} UTC did not complete (${stuck[0].status})` });
  if (lastOk && now.getTime() - Date.parse(lastOk.started_at) > 135 * 60_000) monitorAlerts.push({ key: `monitor_gap:${lastOk.run_slot}`, severity: 'AMBER', text: `No successful monitoring run between ${istTime(lastOk.started_at)} and ${istTime(now)}; missed periods recovered in this run` });
  health.push(lastOk ? `last successful run ${istTime(lastOk.started_at)}` : out.storage ? 'first recorded run' : 'run history unavailable');

  try {
    // 2. Sources (parallel, read-only). Razorpay is read since launch so cumulative figures never depend on earlier runs.
    // Website availability is checked externally (GitHub watchdog): a Netlify function cannot reliably probe its own domain.
    const [meta, orders, rzp] = await Promise.all([
      fetchMeta(env, today, fetchFn), fetchOrders(env, fetchFn),
      fetchRazorpay(env, new Date(Date.parse(LAUNCH_AT) - 6 * 3_600_000).toISOString(), now.toISOString(), fetchFn)
    ]);
    const website = null;
    const inp: Inputs = { meta, rzp, orders, website };
    out.sources = { meta: meta.available, razorpay: rzp.available, orders: orders.available };
    const day = computeDay(today, inp, env, now);

    // 3. History (idempotent upserts keyed by natural ids).
    if (out.storage) {
      const ts = now.toISOString();
      if (meta.available) {
        await store.upsert('commercial_ad_daily', meta.adDays.map((r) => ({ report_date: r.date, ad_id: r.adId, ad_name: r.adName, spend_inr: r.spend, impressions: r.impressions, reach: r.reach, link_clicks: r.linkClicks, landing_page_views: r.lpv, checkouts: r.checkouts, purchases: r.purchases, purchase_value_inr: r.purchaseValue, updated_at: ts })), 'report_date,ad_id');
        const dates = [...new Set([...meta.accountDays.map((d) => d.date), ...meta.adDays.map((d) => d.date)])];
        await store.upsert('commercial_account_daily', dates.map((d) => ({ report_date: d, account_spend_inr: meta.accountDays.filter((x) => x.date === d).reduce((s, x) => s + x.spend, 0), campaign_spend_inr: meta.adDays.filter((x) => x.date === d).reduce((s, x) => s + x.spend, 0), updated_at: ts })), 'report_date');
      }
      if (rzp.available) {
        await store.upsert('commercial_payments', day.pays.filter((p) => p.classification !== 'other').map((p) => ({ payment_id: p.id, razorpay_order_id: p.orderId, order_number: p.orderNumber, sku: p.sku, status: p.status, classification: p.classification, method: p.method, amount_inr: p.amountInr, fee_inr: p.feeInr, tax_inr: p.taxInr, amount_refunded_inr: p.amountRefundedInr, meta_tagged: p.metaTagged, utm_content: p.utmContent, consent: p.consent, error_reason: p.errorReason, payment_created_at: p.createdAt, updated_at: ts })), 'payment_id');
        const ids = new Set(day.pays.filter((p) => p.classification !== 'other').map((p) => p.id));
        await store.upsert('commercial_refunds', rzp.refunds.filter((r) => ids.has(r.paymentId)).map((r) => ({ refund_id: r.id, payment_id: r.paymentId, amount_inr: r.amountInr, status: r.status, refund_created_at: r.createdAt })), 'refund_id');
      }
      await store.upsert('commercial_fulfilment', day.fulfilment.map((f) => ({ order_number: f.orderNumber, sku: f.sku, order_status: f.orderStatus, paid_at: f.paidAt, platforms: f.platforms, email_delivered: f.emailDelivered, ok: f.ok, issues: f.issues, checked_at: ts })), 'order_number');
    }

    // 4. Back-fill daily summaries for missed IST dates (stored; listed in the next email, not emailed one by one).
    const have = new Map<string, any>();
    if (out.storage) for (const r of (await store.req(`commercial_daily_reports?select=report_date,emailed_at&report_date=gte.${LAUNCH_DATE}`, { method: 'GET' })) || []) have.set(r.report_date, r);
    if (out.storage) for (let d = LAUNCH_DATE; d < today; d = addDays(d, 1)) {
      if (have.has(d)) continue;
      const past = computeDay(d, inp, env, now);
      const rep = buildReport(past, inp, [], now);
      if (await store.claim('commercial_daily_reports', { report_date: d, status: rep.status, backfilled: true, report_text: rep.text, payload: rep.summary }, 'report_date')) out.backfilled.push(d);
    }

    // 5. Alerts: once per key per IST day ("once" keys only ever once). Grouped into one email per run.
    const alerts = [...detectAlerts(day, inp, now), ...monitorAlerts];
    const fresh: Alert[] = [];
    for (const a of alerts) {
      const date = a.once ? '1970-01-01' : today;
      const isNew = out.storage ? await store.claim('commercial_alerts', { alert_key: a.key.slice(0, 200), alert_date: date, severity: a.severity, detail: a.text.slice(0, 1000) }, 'alert_key,alert_date') : true;
      if (isNew) fresh.push(a);
    }
    const urgent = fresh.filter((a) => a.severity !== 'INFO' || a.key === 'first_genuine_sale');
    if (urgent.length) {
      const sale = urgent.find((a) => a.key === 'first_genuine_sale');
      const subject = sale ? 'Peregrine: first genuine paying customer' : `Peregrine alert [${urgent.some((a) => a.severity === 'RED') ? 'RED' : 'AMBER'}]: ${urgent[0].text.slice(0, 70)}`;
      const text = urgent.map((a) => `[${a.severity}] ${a.text}`).join('\n') + `\n\nDetected ${istTime(now)} by the cloud commercial monitor. No ads, budgets, payments or refunds were changed.`;
      // Without storage, the key is per IST day so Resend de-duplicates repeats within 24 h.
      const key = `alerts-${out.storage ? slot : today}-${urgent.map((a) => a.key).join(',')}`.replace(/[^\w:,.-]/g, '').slice(0, 250);
      const r = await sendEmail(to, { subject, text, html: `<pre style="font:13px/1.5 monospace;white-space:pre-wrap">${esc(text)}</pre>` }, { fetchFn, idempotencyKey: key, timeoutMs: 8000 });
      if (r.sent) out.alerts = urgent.map((a) => a.text); else health.push(`alert email failed (${r.reason})`);
    }

    // 6. Daily report (today's row refreshes hourly until emailed, then is frozen).
    const rep = buildReport(day, inp, alerts, now, { recovered: out.backfilled, health: health.join('; ') });
    out.status = rep.status; out.reportText = rep.text;
    const row = have.get(today);
    if (out.storage && !row?.emailed_at) await store.upsert('commercial_daily_reports', [{ report_date: today, status: rep.status, report_text: rep.text, payload: rep.summary, generated_at: now.toISOString() }], 'report_date');
    if (opts.previewEmail) {
      const r = await sendEmail(to, { subject: `[TEST] Peregrine Academy — Daily Commercial Report ${today} [${rep.status}]`, text: rep.text, html: `<pre style="font:13px/1.5 monospace;white-space:pre-wrap">${esc(rep.text)}</pre>` }, { fetchFn, idempotencyKey: `report-preview-${slot}`, timeoutMs: 8000 });
      out.previewSent = r.sent; if (!r.sent) out.sendError = r.reason;
    } else if (minute >= REPORT_MINUTE_IST && !row?.emailed_at) {
      const r = await sendEmail(to, { subject: `Peregrine Academy — Daily Commercial Report ${today} [${rep.status}]`, text: rep.text, html: `<pre style="font:13px/1.5 monospace;white-space:pre-wrap">${esc(rep.text)}</pre>` }, { fetchFn, idempotencyKey: `daily-report-${today}`, timeoutMs: 8000 });
      if (r.sent) { out.sent = true; if (out.storage) await store.req(`commercial_daily_reports?report_date=eq.${today}`, { method: 'PATCH', body: { emailed_at: now.toISOString() } }); }
      else out.sendError = r.reason;
    }

    const partial = !meta.available || !rzp.available || !orders.available;
    if (out.storage) await store.req(`commercial_runs?run_slot=eq.${encodeURIComponent(slot)}`, { method: 'PATCH', body: { status: partial ? 'partial' : 'ok', finished_at: new Date().toISOString(), sources: out.sources, alerts_sent: out.alerts.length, report_sent: out.sent, snapshot: rep.summary } });
    return out;
  } catch (e: any) {
    const msg = String(e?.message || 'error').slice(0, 300);
    if (out.storage) await store.req(`commercial_runs?run_slot=eq.${encodeURIComponent(slot)}`, { method: 'PATCH', body: { status: 'failed', finished_at: new Date().toISOString(), error: msg } }).catch(() => {});
    await sendEmail(to, { subject: 'Peregrine alert [AMBER]: commercial monitoring run failed', text: `Run ${slot} failed at ${istTime(now)}: ${msg}\nIt retries automatically next hour; missed periods are recovered.` }, { fetchFn, idempotencyKey: `monitor-failed-${today}`, timeoutMs: 8000 }).catch(() => {});
    throw e;
  }
}

function esc(s: string) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;'); }

/** Read-only data for the management dashboard and the external watchdog. */
export async function readDashboard(env: Env = process.env as Env, fetchFn: Fetch = fetch) {
  const store = new Store(env, fetchFn);
  const [reports, runs, alerts, ads, fulfilment] = await Promise.all([
    store.req('commercial_daily_reports?select=report_date,status,emailed_at,backfilled,payload&order=report_date.desc&limit=60', { method: 'GET' }),
    store.req('commercial_runs?select=run_slot,trigger,started_at,finished_at,status,sources,alerts_sent,report_sent,error,snapshot&order=started_at.desc&limit=24', { method: 'GET' }),
    store.req('commercial_alerts?select=alert_key,alert_date,severity,detail,created_at&order=created_at.desc&limit=30', { method: 'GET' }),
    store.req('commercial_ad_daily?select=report_date,ad_id,ad_name,spend_inr,impressions,link_clicks,landing_page_views,checkouts,purchases,purchase_value_inr&order=report_date.asc&limit=1000', { method: 'GET' }),
    store.req('commercial_fulfilment?select=order_number,sku,order_status,ok,issues,email_delivered,checked_at&order=checked_at.desc&limit=50', { method: 'GET' })
  ]);
  const latest = (runs || []).find((r: any) => r.snapshot);
  return { now: (latest?.snapshot) || null, reports, runs: (runs || []).map(({ snapshot, ...r }: any) => r), alerts, ads, fulfilment };
}

export async function readHealth(env: Env = process.env as Env, now = new Date(), fetchFn: Fetch = fetch) {
  const store = new Store(env, fetchFn);
  let runs: any[] = [];
  try { runs = (await store.req('commercial_runs?select=started_at,status&status=in.(ok,partial)&order=started_at.desc&limit=1', { method: 'GET' })) || []; }
  catch (e) { if (isMissingTable(e)) return { ok: false, lastSuccessfulRunMinutesAgo: null, lastStatus: null, reason: 'history tables not installed' }; throw e; }
  const age = runs[0] ? Math.round((now.getTime() - Date.parse(runs[0].started_at)) / 60_000) : null;
  return { ok: age !== null && age <= 150, lastSuccessfulRunMinutesAgo: age, lastStatus: runs[0]?.status || null };
}
