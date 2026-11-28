/**
 * Removes the access a fully refunded order granted. Both targets are idempotent, so a failed
 * attempt is simply repeated when Razorpay redelivers the refund webhook.
 */
import crypto from 'node:crypto';
import type { OrderItem, StorefrontOrder } from '../order-state-machine.ts';
import { environmentHeaderValue, resolveServiceUrl } from '../environment.ts';
import { canSimulateProvisioning } from './runtime.ts';
import { computeBundleRequestSignature, KHALIJI_BOOK_PRODUCT_KEY } from './book-adapter.ts';
import type { ProvisioningOptions } from './orchestrator.ts';

export type RevocationResult = { order: StorefrontOrder; failures: string[]; changed: boolean };

const CALL_TIMEOUT_MS = 6000;

async function post(url: string, headers: Record<string, string>, body: unknown, fetchFn: typeof fetch) {
  const res = await fetchFn(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Peregrine-Environment': environmentHeaderValue(), ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.json();
}

async function revokeItem(order: StorefrontOrder, item: OrderItem, options: ProvisioningOptions, fetchFn: typeof fetch) {
  // Same rule as granting: simulation is opt-in and never allowed in a hosted deployment.
  if (canSimulateProvisioning(options.simulate)) return;
  if (item.targetPlatform === 'LMS') {
    const lms = resolveServiceUrl('lms', options.lmsApiUrl || process.env.LMS_API_URL);
    const key = options.lmsApiKey || process.env.LMS_API_KEY;
    if (!lms.ok || !key) throw new Error('LMS revocation is not configured');
    const result = await post(`${lms.url}/api/bundles/revoke`, { Authorization: `Bearer ${key}` }, { order_id: order.id }, fetchFn);
    if (result?.success !== true || !['revoked', 'not_found'].includes(result.outcome)) {
      throw new Error('LMS did not confirm revocation');
    }
    return;
  }
  const reader = resolveServiceUrl('reader', options.readerApiUrl || process.env.READER_API_URL);
  const secret = options.handoffSecret || process.env.BUNDLE_HANDOFF_SECRET;
  if (!reader.ok || !secret || secret.length < 32) throw new Error('Reader revocation is not configured');
  // Same identity the grant used (book-adapter.ts).
  const lmsUserId = order.id;
  const email = order.customerEmail.trim().toLowerCase();
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = computeBundleRequestSignature({ timestamp, action: 'revoke', orderId: order.id, lmsUserId, email, productKey: KHALIJI_BOOK_PRODUCT_KEY, secret });
  const result = await post(`${reader.url}/api/bundle?action=revoke`, { 'x-bundle-timestamp': timestamp, 'x-bundle-signature': signature },
    { order_id: order.id, lms_user_id: lmsUserId, email, product_key: KHALIJI_BOOK_PRODUCT_KEY, reason: 'Order fully refunded.', request_id: crypto.randomUUID() }, fetchFn);
  if (result?.ok !== true || result.revoked !== true) throw new Error('Reader did not confirm revocation');
}

/** Every LMS and Reader item not yet revoked is revoked, including ones whose grant never succeeded. */
export async function revokeRefundedOrder(order: StorefrontOrder, options: ProvisioningOptions, fetchFn: typeof fetch = fetch): Promise<RevocationResult> {
  const failures: string[] = [];
  let changed = false;
  const items: OrderItem[] = [];
  for (const item of order.items || []) {
    if (item.targetPlatform === 'AIAS' || item.provisioningStatus === 'revoked') {
      items.push(item);
      continue;
    }
    try {
      await revokeItem(order, item, options, fetchFn);
      items.push({ ...item, provisioningStatus: 'revoked', claimToken: undefined, claimUrl: undefined, lastError: undefined });
      changed = true;
    } catch (err: any) {
      failures.push(`${item.targetPlatform}: ${err?.message || 'error'}`);
      items.push(item);
    }
  }
  return { order: { ...order, items }, failures, changed };
}
