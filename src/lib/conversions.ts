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

/** Shared delivery to Meta: bounded, never throws, logs no personal data. */
async function postEvents(body: object, label: string, options?: { fetchFn?: typeof fetch; timeoutMs?: number }): Promise<{ sent: boolean; reason?: string }> {
  const pixelId = process.env.META_PIXEL_ID || process.env.NEXT_PUBLIC_META_PIXEL_ID;
  const token = process.env.META_CAPI_ACCESS_TOKEN;
  if (!pixelId || !token) return { sent: false, reason: 'not_configured' };
  if (!serverConversionsAllowed()) return { sent: false, reason: 'not_production' };
  try {
    const res = await (options?.fetchFn || fetch)(`https://graph.facebook.com/${process.env.META_GRAPH_API_VERSION || 'v25.0'}/${encodeURIComponent(pixelId)}/events?access_token=${encodeURIComponent(token)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(options?.timeoutMs ?? 3000),
      body: JSON.stringify({ ...body, ...(process.env.META_CAPI_TEST_EVENT_CODE ? { test_event_code: process.env.META_CAPI_TEST_EVENT_CODE } : {}) })
    });
    if (!res.ok) { console.error(`[conversions] Meta rejected ${label}: HTTP ${res.status}`); return { sent: false, reason: `http_${res.status}` }; }
    return { sent: true };
  } catch (err: any) {
    console.error(`[conversions] Meta error for ${label}: ${err?.name || 'Error'}`);
    return { sent: false, reason: 'error' };
  }
}

/** The reason an order must not be reported to advertising platforms, or null. Same rules for Purchase and Refund. */
export function notReportable(order: StorefrontOrder): string | null {
  if (!order.razorpayPaymentId) return 'not_verified';
  if (order.amountInr <= 0) return 'zero_value';
  if (isOwnerUatOrder(order)) return 'owner_uat';
  if (isPrivateOfferOrder(order)) return 'private_offer';
  const consent = ((order.metadata as any)?.attribution || {}).consent;
  return consent === 'granted' ? null : consent === 'denied' ? 'consent_denied' : 'consent_not_granted';
}

/**
 * Refund of a reported sale. Meta has no standard refund event and does not subtract it from Purchase value, so this is a
 * custom event for reporting. Sent once per Razorpay refund id, only for the sale's own payment, never for a duplicate charge.
 */
export async function reportRefund(order: StorefrontOrder, refund: { id: string; paymentId: string; amountPaise: number; at?: number }, options?: { fetchFn?: typeof fetch; timeoutMs?: number }): Promise<{ sent: boolean; reason?: string }> {
  const skip = refund.paymentId !== order.razorpayPaymentId ? 'duplicate_charge' : notReportable(order);
  if (skip) return { sent: false, reason: skip };
  const [purchase] = buildMetaPurchasePayload(order).data;
  const now = Math.floor(Date.now() / 1000);
  return postEvents({ data: [{ ...purchase, event_name: 'Refund', event_id: refund.id, event_time: Math.min(refund.at || now, now), custom_data: { ...purchase.custom_data, value: refund.amountPaise / 100 } }] }, `refund ${order.orderNumber}`, options);
}

/** Reference shown in a WhatsApp enquiry and carried by the payment link. Random: it identifies an enquiry, not a person. */
export const LEAD_REF = /^[A-HJ-NP-Z2-9]{6}$/;

/**
 * A WhatsApp enquiry the operator has judged to be a real prospect. Only a hashed phone number leaves the server, only when
 * the operator confirms the person agreed, and never any message text. Nothing is stored here.
 */
export async function reportQualifiedLead(lead: { ref: string; phone: string; consent: boolean; sku?: string }, options?: { fetchFn?: typeof fetch; timeoutMs?: number }): Promise<{ sent: boolean; reason?: string }> {
  if (lead.consent !== true) return { sent: false, reason: 'consent_not_granted' };
  if (!LEAD_REF.test(lead.ref || '')) return { sent: false, reason: 'invalid_ref' };
  const phone = normalizePhone(lead.phone);
  if (!phone || phone.length < 11) return { sent: false, reason: 'phone_needs_country_code' };
  return postEvents({ data: [{
    event_name: 'QualifiedLead', event_time: Math.floor(Date.now() / 1000), event_id: `lead-${lead.ref}`, action_source: 'system_generated',
    user_data: { ph: [sha256(phone)] },
    custom_data: { event_source: 'crm', lead_event_source: 'Peregrine WhatsApp', ...(lead.sku ? { content_ids: [lead.sku] } : {}) }
  }] }, `lead ${lead.ref}`, options);
}

function normalizePhone(phone?: string): string | undefined {
  if (!phone) return undefined;
  const digits = phone.replace(/\D/g, '').replace(/^0+/, '');
  // Meta matches only numbers with a country code. A bare 10-digit number starting 6-9 is an Indian mobile; any other
  // number without + or a code is ambiguous, so it is left out rather than sent wrong.
  if (/^[6-9]\d{9}$/.test(digits) && !phone.trim().startsWith('+')) return `91${digits}`;
  return digits.length >= 11 && digits.length <= 15 ? digits : undefined;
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
  // Meta requires the browser's user agent for website events. It is kept on the order only with consent.
  if (attribution.client_user_agent) userData.client_user_agent = attribution.client_user_agent;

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
