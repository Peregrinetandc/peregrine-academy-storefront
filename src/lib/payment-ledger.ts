/**
 * Payment ledger helpers: duplicate captured payments, refunds and ownership checks.
 *
 * All functions are pure (no I/O); callers persist the returned order. Records are idempotent by
 * Razorpay payment id / refund id, so replayed webhooks never double count.
 */
import { oneYearFromPayment, readerAccessExpiresAt } from '../config/products.ts';
import { toPaise } from './money.ts';
import { canTransitionOrder, type StorefrontOrder } from './order-state-machine.ts';

export interface DuplicatePaymentRecord {
  paymentId: string;
  amountPaise: number;
  currency: string;
  detectedAt: string;
  source: 'webhook' | 'verify' | 'reconcile';
  status: 'refund_required' | 'refunded';
  refundedPaise: number;
}

export interface RefundRecord {
  refundId: string;
  paymentId: string;
  amountPaise: number;
  status: string;
  recordedAt: string;
}

function meta(order: StorefrontOrder): Record<string, any> {
  return { ...(order.metadata || {}) };
}

/** Records a second captured payment for an order that is already paid. Idempotent by payment id. */
export function recordDuplicatePayment(
  order: StorefrontOrder,
  payment: { id: string; amount: number; currency: string },
  source: DuplicatePaymentRecord['source'],
  now: Date = new Date()
): { order: StorefrontOrder; isNew: boolean } {
  const m = meta(order);
  const list: DuplicatePaymentRecord[] = Array.isArray(m.duplicatePayments) ? [...m.duplicatePayments] : [];
  if (list.some((d) => d.paymentId === payment.id) || order.razorpayPaymentId === payment.id) {
    return { order, isNew: false };
  }
  list.push({
    paymentId: payment.id,
    amountPaise: Number(payment.amount) || 0,
    currency: payment.currency || order.currency,
    detectedAt: now.toISOString(),
    source,
    status: 'refund_required',
    refundedPaise: 0
  });
  m.duplicatePayments = list;
  return { order: { ...order, metadata: m, updatedAt: now.toISOString() }, isNew: true };
}

/**
 * Applies a Razorpay refund to the order (primary payment) or to a recorded duplicate payment.
 * A full refund of the primary payment moves the order to 'refunded' when the state machine allows
 * it; otherwise the refund is recorded and flagged for review. Access is never revoked here.
 */
export function applyRefund(
  order: StorefrontOrder,
  refund: { id: string; payment_id: string; amount: number; status?: string },
  now: Date = new Date()
): { order: StorefrontOrder; isNew: boolean; target: 'primary' | 'duplicate' | 'unknown'; fullyRefunded: boolean } {
  const m = meta(order);
  const refunds: RefundRecord[] = Array.isArray(m.refunds) ? [...m.refunds] : [];
  if (refunds.some((r) => r.refundId === refund.id)) {
    return { order, isNew: false, target: 'unknown', fullyRefunded: order.status === 'refunded' };
  }
  const amountPaise = Number(refund.amount) || 0;
  refunds.push({
    refundId: refund.id,
    paymentId: refund.payment_id,
    amountPaise,
    status: refund.status || 'processed',
    recordedAt: now.toISOString()
  });
  m.refunds = refunds;

  const duplicates: DuplicatePaymentRecord[] = Array.isArray(m.duplicatePayments) ? m.duplicatePayments.map((d: DuplicatePaymentRecord) => ({ ...d })) : [];
  const dup = duplicates.find((d) => d.paymentId === refund.payment_id);
  if (dup) {
    dup.refundedPaise = (dup.refundedPaise || 0) + amountPaise;
    if (dup.refundedPaise >= dup.amountPaise) dup.status = 'refunded';
    m.duplicatePayments = duplicates;
    return { order: { ...order, metadata: m, updatedAt: now.toISOString() }, isNew: true, target: 'duplicate', fullyRefunded: false };
  }

  if (refund.payment_id !== order.razorpayPaymentId) {
    m.refundReview = 'refund_for_unknown_payment';
    return { order: { ...order, metadata: m, updatedAt: now.toISOString() }, isNew: true, target: 'unknown', fullyRefunded: false };
  }

  const primaryRefunded = refunds.filter((r) => r.paymentId === order.razorpayPaymentId).reduce((sum, r) => sum + r.amountPaise, 0);
  const fullyRefunded = primaryRefunded >= toPaise(order.amountInr);
  m.refundedPaise = primaryRefunded;
  let status = order.status;
  if (fullyRefunded && status !== 'refunded') {
    const path: StorefrontOrder['status'][] = status === 'refund_pending' ? ['refunded'] : ['refund_pending', 'refunded'];
    let probe: StorefrontOrder = { ...order };
    let ok = true;
    for (const next of path) {
      if (!canTransitionOrder(probe, next)) { ok = false; break; }
      probe = { ...probe, status: next };
    }
    if (ok) status = 'refunded';
    else m.refundReview = `full_refund_recorded_but_status_${status}_kept`;
  } else if (!fullyRefunded) {
    m.refundStatus = 'partially_refunded';
  }
  if (fullyRefunded) {
    m.refundStatus = 'refunded';
    m.accessReview = 'revoke_access_manually_per_support_sop';
  }
  return { order: { ...order, status, metadata: m, updatedAt: now.toISOString() }, isNew: true, target: 'primary', fullyRefunded };
}

export type OwnershipConflict =
  | { kind: 'none' }
  | { kind: 'owned'; message: string }
  | { kind: 'delivery_pending'; message: string; orderNumber: string };

/**
 * Blocks accidental repeat purchases by the same email:
 *  - every product in the new purchase is already owned (Reader lifetime, or within its year for one-year orders; LMS within its year), or
 *  - an earlier payment for the same product is still being delivered (paid but not yet fulfilled).
 * Refunded orders do not count. Buying the LMS again after its year ends is allowed (renewal).
 */
export function findOwnershipConflict(
  existingPaidOrders: StorefrontOrder[],
  requestedPlatforms: Array<'LMS' | 'BOOK_READER' | 'AIAS'>,
  sku: string,
  now: Date = new Date()
): OwnershipConflict {
  const live = existingPaidOrders.filter((o) => !['refunded', 'refund_pending', 'pending_payment', 'draft'].includes(o.status));
  const pending = live.find((o) => o.sku === sku && ['paid', 'provisioning', 'partially_provisioned', 'failed'].includes(o.status));
  if (pending) {
    return {
      kind: 'delivery_pending',
      orderNumber: pending.orderNumber,
      message: `We already have your payment for this product (order ${pending.orderNumber}) and are completing delivery, so you have not been charged again. Use "Email my access links" or contact support.`
    };
  }
  const owns = (platform: 'LMS' | 'BOOK_READER') =>
    live.some((o) => {
      if (o.status !== 'fulfilled') return false;
      const item = (o.items || []).find((i) => i.targetPlatform === platform);
      if (!item || item.provisioningStatus === 'revoked') return false;
      if (platform === 'BOOK_READER') {
        const readerEnds = readerAccessExpiresAt(o);
        return !readerEnds || new Date(readerEnds).getTime() > now.getTime();
      }
      // No recorded payment time: treat the course as owned, so the buyer is sent to support instead of being charged twice.
      const expires = item.accessExpiresAt || oneYearFromPayment(o);
      return !expires || new Date(expires).getTime() > now.getTime();
    });
  const paidPlatforms = requestedPlatforms.filter((p) => p !== 'AIAS') as Array<'LMS' | 'BOOK_READER'>;
  if (paidPlatforms.length > 0 && paidPlatforms.every((p) => owns(p))) {
    return {
      kind: 'owned',
      message: 'You already have access to this with this email address, so we have not created a new payment. Use "Email my access links" to restore access on any device.'
    };
  }
  return { kind: 'none' };
}
