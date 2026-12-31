import { createHash, timingSafeEqual } from 'node:crypto';
import type { OrderItem, StorefrontOrder } from './order-state-machine.ts';
import { executeOrderProvisioning, type ProvisioningOptions } from './provisioning/orchestrator.ts';
import { SPOKEN_EMIRATI_COURSE_ID } from './provisioning/lms-adapter.ts';
import { notifyOrderOutcome } from './email.ts';
import { revokeRefundedOrder } from './provisioning/revocation.ts';

/**
 * Free live check of Package delivery, using the same code as a paid order. Off unless all three server
 * settings exist: FULFILMENT_CHECK_SHA256 (hash of a long random code), FULFILMENT_CHECK_EMAIL and
 * FULFILMENT_CHECK_EXPIRES (ISO time, at most 24 hours ahead). It can grant access to that one email
 * only. Nothing is stored as an order and no payment is involved. Remove any setting to turn it off.
 * A second step (runRefundCheck) removes that same access with the code a full refund uses.
 */
export function fulfilmentCheckAllowed(code: unknown, env: Record<string, string | undefined> = process.env, now = Date.now()): string | null {
  const hash = (env.FULFILMENT_CHECK_SHA256 || '').trim().toLowerCase();
  const email = (env.FULFILMENT_CHECK_EMAIL || '').trim().toLowerCase();
  const expires = Date.parse((env.FULFILMENT_CHECK_EXPIRES || '').trim());
  if (!/^[0-9a-f]{64}$/.test(hash) || !/^[^@\s]+@[^@\s]+$/.test(email) || !Number.isFinite(expires)) return null;
  if (now >= expires || expires - now > 24 * 60 * 60 * 1000) return null;
  if (typeof code !== 'string' || code.length < 32 || code.length > 200) return null;
  return timingSafeEqual(createHash('sha256').update(code).digest(), Buffer.from(hash, 'hex')) ? email : null;
}

/** One code always gives the same order id, so repeating the check cannot create a second enrolment. */
function orderIdFor(code: string): string {
  const h = createHash('sha256').update(`peregrine-fulfilment-check:${code}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function checkOrder(code: string, email: string): StorefrontOrder {
  const now = new Date().toISOString();
  const item = (id: string, sku: string, name: string, targetPlatform: OrderItem['targetPlatform']): OrderItem =>
    ({ id, sku, name, targetPlatform, unitPriceInr: 0, quantity: 1, provisioningStatus: 'pending', retryCount: 0 });
  return {
    id: orderIdFor(code), orderNumber: `PRGN-CHECK-${orderIdFor(code).slice(0, 8).toUpperCase()}`,
    customerEmail: email, customerName: 'Internal Delivery Check', sku: 'SKU_BUNDLE_ALL_IN_ONE',
    items: [item('check-lms', 'SKU_LMS_SPOKEN_ARABIC', 'Spoken Arabic LMS Course', 'LMS'), item('check-book', 'SKU_BOOK_KHALIJI_STORIES', 'Spoken Arabic Digital Reader', 'BOOK_READER')],
    amountInr: 0, currency: 'INR', status: 'paid', createdAt: now, updatedAt: now, paymentVerifiedAt: now,
    metadata: { internalCheck: true, readerAccess: 'one_year' } // the same terms as a Package sold today
  };
}

/** Removes the check's own access exactly as a full refund does, then proves the same order cannot be granted again. */
export async function runRefundCheck(code: string, email: string, options: ProvisioningOptions, fetchFn: typeof fetch = fetch) {
  const order = checkOrder(code, email);
  const removed = await revokeRefundedOrder(order, options, fetchFn);
  const regrant = await executeOrderProvisioning(order, options);
  const items = removed.order.items.map((i, n) => ({
    platform: i.targetPlatform, removed: i.provisioningStatus === 'revoked', regrantRefused: regrant.order.items[n].provisioningStatus === 'failed'
  }));
  return { passed: removed.failures.length === 0 && items.every((i) => i.removed && i.regrantRefused), orderNumber: order.orderNumber, items, failures: removed.failures };
}

export async function runFulfilmentCheck(code: string, email: string, options: ProvisioningOptions, fetchFn: typeof fetch = fetch) {
  const order = checkOrder(code, email);
  const view = (o: StorefrontOrder) => ({ status: o.status, items: o.items.map((i) => ({ platform: i.targetPlatform, status: i.provisioningStatus, attempts: i.retryCount, error: i.lastError?.slice(0, 160) })) });

  // 1. The LMS refuses a wrong key: the Reader must still be granted and the order must stay open for retry.
  const broken = await executeOrderProvisioning(order, { ...options, lmsApiKey: 'deliberately-wrong-key-for-delivery-check' });
  const afterFailure = view(broken.order);
  // 2. The retry must finish the Course without granting the Reader twice.
  const fixed = await executeOrderProvisioning(broken.order, options);
  const afterRetry = view(fixed.order);
  // 3. The same enrolment again: same id, already enrolled, and the access period.
  const again = await fetchFn(`${options.lmsApiUrl}/api/bundles/enroll`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${options.lmsApiKey}` }, signal: AbortSignal.timeout(10000),
    body: JSON.stringify({ order_id: order.id, email, name: order.customerName, course_id: SPOKEN_EMIRATI_COURSE_ID })
  }).then(async (r) => ({ http: r.status, body: await r.json().catch(() => ({})) as any })).catch((e) => ({ http: 0, body: { error: String(e?.message || e) } as any }));
  const enrolmentId = fixed.order.items[0].externalRefId;
  const repeat = { http: again.http, alreadyEnrolled: again.body.already_enrolled ?? null, sameEnrolment: Boolean(enrolmentId) && again.body.enrollment_id === enrolmentId, accessExpiresAt: again.body.access_expires_at ?? null };
  // The Reader adapter fails the delivery unless the Reader confirms the date it was sent, so with the switch on these are both services' answers.
  const courseEnds = fixed.order.items[0].accessExpiresAt ?? null, readerEnds = process.env.READER_END_DATES_ENABLED === 'true' ? fixed.order.items[1].accessExpiresAt ?? null : null;
  const sameExpiry = fixed.allSucceeded && Boolean(courseEnds) && Boolean(readerEnds) && Date.parse(courseEnds!) === Date.parse(readerEnds!);
  // 4. The buyer's email, exactly as after a sale.
  const mailed = fixed.allSucceeded ? (await notifyOrderOutcome(fixed.order, { fetchFn })).metadata?.emails?.delivered : null;
  return {
    passed: afterFailure.status === 'partially_provisioned' && fixed.allSucceeded && repeat.sameEnrolment,
    orderNumber: order.orderNumber, afterFailure, afterRetry, repeat, expiry: { course: courseEnds, reader: readerEnds, same: sameExpiry }, email: mailed ? { sent: mailed.sent, reason: mailed.reason } : null
  };
}
