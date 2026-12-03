/**
 * Scheduled commercial monitor: hourly at :22 UTC (= :52 IST), published production deploys only.
 * Read-only towards Meta, Razorpay and orders. Daily report once per IST date at/after 19:52 IST.
 */
import { runCommercialMonitor } from '../../src/lib/commercial/monitor.ts';

export default async function handler() {
  try {
    const r = await runCommercialMonitor();
    console.log(`[commercial-monitor] slot=${r.slot} skipped=${r.skipped} status=${r.status} sources=${JSON.stringify(r.sources || {})} sent=${r.sent} alerts=${r.alerts.length} backfilled=${r.backfilled.length}`);
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  } catch (err: any) {
    console.error(`[commercial-monitor] failed: ${String(err?.message || 'error').slice(0, 200)}`);
    return new Response(JSON.stringify({ ok: false }), { status: 500, headers: { 'Content-Type': 'application/json' } });
  }
}

export const config = { schedule: '22 * * * *' };
