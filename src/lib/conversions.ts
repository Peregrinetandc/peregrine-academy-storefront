import crypto from 'node:crypto';
import type { StorefrontOrder } from './order-state-machine.ts';
import { serverConversionsAllowed } from './environment.ts';
import { PROMOTIONS } from '../config/promotions.ts';

/**
 * Privately shared offers (e.g. the student link) are not advertising conversions. Public campaigns that
 * keep the visitor's own ad attribution (keepClientAttribution, e.g. the WALD offer) are reported normally.
 * An unknown campaign fails closed and is treated as private.
 */
export function isPrivateOfferOrder(order: Pick<StorefrontOrder, 'metadata'>): boolean {
  const campaign = (order.metadata as any)?.promotion?.campaign;
  if (!campaign) return false;
  const promotion = PROMOTIONS.find((p) => p.campaign === campaign);
  return !promotion?.keepClientAttribution;
}

/**
 * Server-side conversion reporting (Meta Conversions API).
 *
 * - Fires ONLY for orders whose payment has been verified server-side (status paid or later).
 * - event_id = <orderNumber>, identical to the browser Pixel eventID, so Meta deduplicates.
 * - Never throws and never blocks fulfilment: bounded by a timeout, errors are logged without PII.
 * - Disabled unless META_PIXEL_ID and META_CAPI_ACCESS_TOKEN are configured.
 * - Requires explicit consent ('granted'); unset, declined or withdrawn consent sends nothing.
 * - Production only (non-production may send Meta Test Events when META_CAPI_TEST_EVENT_CODE is set).
 */

const PAID_STATUSES = new Set(['paid', 'provisioning', 'partially_provisioned', 'fulfilled', 'failed']);

/** Same id the browser sends (fbq eventID / oaiq event_id = order number), so platforms deduplicate. */
export function purchaseEventId(order: Pick<StorefrontOrder, 'orderNumber'>): string {
  return order.orderNumber;
}

/** Owner acceptance-test orders: flagged at creation (metadata.ownerUat) and numbered PRGN-UAT-*. */
export function isOwnerUatOrder(order: Pick<StorefrontOrder, 'orderNumber' | 'metadata'>): boolean {
  return Boolean((order.metadata as any)?.ownerUat) || /^PRGN-UAT-/i.test(order.orderNumber || '');
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function normalizePhone(phone?: string): string | undefined {
  if (!phone) return undefined;
  const digits = phone.replace(/\D/g, '');
  return digits.length >= 7 ? digits : undefined;
}

export function buildMetaPurchasePayload(order: StorefrontOrder, nowSeconds = Math.floor(Date.now() / 1000)) {
  const attribution = ((order.metadata as any)?.attribution || {}) as Record<string, string>;
  const email = (order.customerEmail || '').trim().toLowerCase();
  const phone = normalizePhone(order.customerPhone);
  const userData: Record<string, unknown> = {
    em: [sha256(email)],
    external_id: [sha256(email)]
  };
  if (phone) userData.ph = [sha256(phone)];
  if (attribution.fbp) userData.fbp = attribution.fbp;
  if (attribution.fbc) userData.fbc = attribution.fbc;

  const paidAt = order.paymentVerifiedAt ? Math.floor(new Date(order.paymentVerifiedAt).getTime() / 1000) : nowSeconds;

  return {
    data: [
      {
        event_name: 'Purchase',
        event_time: Math.min(paidAt, nowSeconds),
        event_id: purchaseEventId(order),
        action_source: 'website',
        event_source_url: attribution.landing_page || process.env.NEXT_PUBLIC_STOREFRONT_URL || 'https://www.peregrineacademy.in',
        user_data: userData,
        custom_data: {
          currency: order.currency,
          value: order.amountInr,
          order_id: order.orderNumber,
          content_ids: [order.sku],
          content_type: 'product',
          num_items: 1
        }
      }
    ],
    ...(process.env.META_CAPI_TEST_EVENT_CODE ? { test_event_code: process.env.META_CAPI_TEST_EVENT_CODE } : {})
  };
}

export async function reportVerifiedPurchase(
  order: StorefrontOrder,
  options?: { fetchFn?: typeof fetch; timeoutMs?: number }
): Promise<{ sent: boolean; reason?: string }> {
  try {
    const pixelId = process.env.META_PIXEL_ID || process.env.NEXT_PUBLIC_META_PIXEL_ID;
    const token = process.env.META_CAPI_ACCESS_TOKEN;
    if (!pixelId || !token) return { sent: false, reason: 'not_configured' };
    if (!PAID_STATUSES.has(order.status) || !order.razorpayPaymentId) return { sent: false, reason: 'not_verified' };
    if (order.amountInr <= 0) return { sent: false, reason: 'zero_value' };
    // Owner acceptance-test purchases are never reported as advertising conversions.
    if (isOwnerUatOrder(order)) return { sent: false, reason: 'owner_uat' };
    // Privately shared offer sales (e.g. student offers) are not advertising conversions.
    if (isPrivateOfferOrder(order)) return { sent: false, reason: 'private_offer' };
    // No purchase event and no customer data leave the server unless consent was explicitly granted.
    const consent = ((order.metadata as any)?.attribution || {}).consent;
    if (consent !== 'granted') return { sent: false, reason: consent === 'denied' ? 'consent_denied' : 'consent_not_granted' };
    // Production only; a non-production deployment may send only Meta Test Events (test code set).
    if (!serverConversionsAllowed()) return { sent: false, reason: 'not_production' };

    const fetchFn = options?.fetchFn || fetch;
    const version = process.env.META_GRAPH_API_VERSION || 'v25.0';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options?.timeoutMs ?? 3000);
    try {
      const res = await fetchFn(`https://graph.facebook.com/${version}/${encodeURIComponent(pixelId)}/events?access_token=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildMetaPurchasePayload(order)),
        signal: controller.signal
      } as any);
      if (!res.ok) {
        console.error(`[conversions] Meta CAPI rejected purchase for ${order.orderNumber}: HTTP ${res.status}`);
        return { sent: false, reason: `http_${res.status}` };
      }
      return { sent: true };
    } finally {
      clearTimeout(timer);
    }
  } catch (err: any) {
    console.error(`[conversions] Meta CAPI error for ${order?.orderNumber}: ${err?.name || 'Error'}`);
    return { sent: false, reason: 'error' };
  }
}
