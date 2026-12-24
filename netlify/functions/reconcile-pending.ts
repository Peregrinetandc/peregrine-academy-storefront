/**
 * Scheduled reconciliation (Netlify Scheduled Function, hourly, published production deploys only).
 * Checks pending orders older than 15 minutes against Razorpay and fulfils captured payments exactly
 * once, then retries access for paid orders whose delivery is incomplete. Never creates charges. Runs regardless of STOREFRONT_SALES_ENABLED.
 */
import { handleReconcilePendingOrders, handleRetryUndelivered } from '../../src/api/orders.ts';

export default async function handler() {
  try {
    const summary = await handleReconcilePendingOrders();
    console.log(`[reconcile-pending] checked=${summary.checked} progressed=${summary.progressed} pending=${summary.stillPending} errors=${summary.errors}`);
    const retry = await handleRetryUndelivered();
    console.log(`[retry-delivery] found=${retry.found} delivered=${retry.delivered} stillFailing=${retry.stillFailing}`);
    return new Response(JSON.stringify({ ...summary, retry }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  } catch (err: any) {
    console.error(`[reconcile-pending] failed: ${err?.message || 'error'}`);
    return new Response(JSON.stringify({ error: 'reconcile failed' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
  }
}

export const config = { schedule: '@hourly' };
