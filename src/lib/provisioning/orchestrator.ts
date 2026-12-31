import { needsPaymentTime, oneYearFromPayment, readerAccessExpiresAt } from '../../config/products.ts';
import { type StorefrontOrder, type OrderItem, transitionOrder } from '../order-state-machine.ts';
import { provisionLmsCourse } from './lms-adapter.ts';
import { provisionBookReader } from './book-adapter.ts';
import { provisionAiasTutor } from './aias-adapter.ts';

export interface ProvisioningOptions {
  lmsApiUrl?: string;
  lmsApiKey?: string;
  readerApiUrl?: string;
  handoffSecret?: string;
  aiasApiUrl?: string;
  aiasSecret?: string;
  simulate?: boolean;
}

export interface OrchestrationResult {
  order: StorefrontOrder;
  allSucceeded: boolean;
  provisionedCount: number;
  failedCount: number;
  itemResults: {
    sku: string;
    targetPlatform: string;
    success: boolean;
    error?: string;
  }[];
}

/**
 * Orchestrates multi-product fulfillment across LMS, Digital Reader, and AIAS.
 * Idempotent: Skips items already in 'granted' status.
 */
export async function executeOrderProvisioning(
  order: StorefrontOrder,
  options?: ProvisioningOptions
): Promise<OrchestrationResult> {
  // Idempotency: If already fulfilled, return directly
  if (order.status === 'fulfilled') {
    return {
      order,
      allSucceeded: true,
      provisionedCount: order.items.length,
      failedCount: 0,
      itemResults: order.items.map(i => ({
        sku: i.sku,
        targetPlatform: i.targetPlatform,
        success: true
      }))
    };
  }

  // Safety Invariant: Refuse to provision paused orders unless explicitly authorized for testing
  const isPausedOrder = Boolean((order.metadata as any)?.isPaused);
  const isAuthorizedTestBundle = Boolean(
    options?.simulate ||
    (order.metadata as any)?.allowPausedBundleForTesting
  );

  if (isPausedOrder && !isAuthorizedTestBundle) {
    return {
      order,
      allSucceeded: false,
      provisionedCount: 0,
      failedCount: order.items.length,
      itemResults: order.items.map(i => ({
        sku: i.sku,
        targetPlatform: i.targetPlatform,
        success: false,
        error: 'Provisioning forbidden: This order is marked paused.'
      }))
    };
  }

  // Must be in 'paid' or 'partially_provisioned' to start provisioning
  let currentOrder = transitionOrder(order, 'provisioning');
  // Recoverable hold: nothing is granted and no end date is guessed. The order stays paid and undelivered, support is
  // alerted, and the normal delivery retry completes it once payment_verified_at is recorded.
  const held = needsPaymentTime(currentOrder);
  const updatedItems: OrderItem[] = [];
  const itemResults: OrchestrationResult['itemResults'] = [];
  let provisionedCount = 0;
  let failedCount = 0;

  for (const item of currentOrder.items) {
    // If this item was already granted, preserve it
    if (item.provisioningStatus === 'granted') {
      updatedItems.push(item);
      provisionedCount++;
      itemResults.push({
        sku: item.sku,
        targetPlatform: item.targetPlatform,
        success: true
      });
      continue;
    }

    const itemCopy: OrderItem = {
      ...item,
      provisioningStatus: 'in_progress',
      retryCount: (item.retryCount || 0) + 1
    };

    try {
      if (held) throw new Error('HELD_NO_PAYMENT_TIME: the verified payment time is missing or invalid. Record it, then retry delivery.');
      if (item.targetPlatform === 'LMS') {
        const result = await provisionLmsCourse(
          {
            orderId: currentOrder.id,
            customerEmail: currentOrder.customerEmail,
            customerName: currentOrder.customerName,
            accessExpiresAt: oneYearFromPayment(currentOrder),
            includesReader: currentOrder.items.some((i) => i.targetPlatform === 'BOOK_READER')
          },
          options
        );

        if (result.success) {
          itemCopy.provisioningStatus = 'granted';
          itemCopy.accessGrantedAt = new Date().toISOString();
          itemCopy.claimUrl = result.courseUrl;
          itemCopy.externalRefId = result.enrollmentId;
          itemCopy.accessExpiresAt = result.accessExpiresAt || oneYearFromPayment(currentOrder);
          itemCopy.lastError = undefined;
          provisionedCount++;
          itemResults.push({ sku: item.sku, targetPlatform: item.targetPlatform, success: true });
        } else {
          itemCopy.provisioningStatus = 'failed';
          itemCopy.lastError = result.error || result.message;
          failedCount++;
          itemResults.push({ sku: item.sku, targetPlatform: item.targetPlatform, success: false, error: itemCopy.lastError });
        }
      } else if (item.targetPlatform === 'BOOK_READER') {
        const result = await provisionBookReader(
          {
            orderId: currentOrder.id,
            customerEmail: currentOrder.customerEmail,
            customerName: currentOrder.customerName,
            // Off until the Reader database has access_expires_at: without it a dated grant fails and nothing is delivered.
            accessExpiresAt: process.env.READER_END_DATES_ENABLED === 'true' ? readerAccessExpiresAt(currentOrder) : undefined
          },
          options
        );

        if (result.success) {
          itemCopy.provisioningStatus = 'granted';
          itemCopy.accessGrantedAt = new Date().toISOString();
          itemCopy.claimToken = result.claimToken;
          itemCopy.claimUrl = result.claimUrl;
          itemCopy.accessExpiresAt = readerAccessExpiresAt(currentOrder);
          itemCopy.lastError = undefined;
          provisionedCount++;
          itemResults.push({ sku: item.sku, targetPlatform: item.targetPlatform, success: true });
        } else {
          itemCopy.provisioningStatus = 'failed';
          itemCopy.lastError = result.error || result.message;
          failedCount++;
          itemResults.push({ sku: item.sku, targetPlatform: item.targetPlatform, success: false, error: itemCopy.lastError });
        }
      } else if (item.targetPlatform === 'AIAS') {
        const result = await provisionAiasTutor(
          {
            orderId: currentOrder.id,
            customerEmail: currentOrder.customerEmail
          },
          options
        );

        if (result.success) {
          itemCopy.provisioningStatus = 'granted';
          itemCopy.accessGrantedAt = result.startsAt || new Date().toISOString();
          itemCopy.accessExpiresAt = result.expiresAt;
          itemCopy.claimToken = result.activationCode;
          itemCopy.claimUrl = result.tutorUrl;
          itemCopy.lastError = undefined;
          provisionedCount++;
          itemResults.push({ sku: item.sku, targetPlatform: item.targetPlatform, success: true });
        } else {
          itemCopy.provisioningStatus = 'failed';
          itemCopy.lastError = result.error || result.message;
          failedCount++;
          itemResults.push({ sku: item.sku, targetPlatform: item.targetPlatform, success: false, error: itemCopy.lastError });
        }
      }
    } catch (err: any) {
      itemCopy.provisioningStatus = 'failed';
      itemCopy.lastError = err.message || String(err);
      failedCount++;
      itemResults.push({ sku: item.sku, targetPlatform: item.targetPlatform, success: false, error: itemCopy.lastError });
    }

    updatedItems.push(itemCopy);
  }

  currentOrder.items = updatedItems;

  // Determine final order status based on item statuses
  const totalItems = currentOrder.items.length;
  if (provisionedCount === totalItems) {
    currentOrder = transitionOrder(currentOrder, 'fulfilled');
  } else if (provisionedCount > 0 && failedCount > 0) {
    currentOrder = transitionOrder(currentOrder, 'partially_provisioned');
  } else {
    currentOrder = transitionOrder(currentOrder, 'failed');
  }

  return {
    order: currentOrder,
    allSucceeded: provisionedCount === totalItems,
    provisionedCount,
    failedCount,
    itemResults
  };
}

/**
 * Retries provisioning for orders in 'partially_provisioned' or 'failed' status.
 */
export function isInterruptedPaidOrder(order: StorefrontOrder): boolean {
  // Allow an interrupted, verified payment to be recovered after the active request has timed out.
  return order.status === 'paid' && Boolean(order.razorpayPaymentId) &&
    Date.now() - Date.parse(order.updatedAt) >= 10 * 60 * 1000;
}

export async function retryOrderProvisioning(
  order: StorefrontOrder,
  options?: ProvisioningOptions
): Promise<OrchestrationResult> {
  if (order.status !== 'partially_provisioned' && order.status !== 'failed' && !isInterruptedPaidOrder(order)) {
    throw new Error(`Cannot retry order in status '${order.status}'. Only failed, partially provisioned or interrupted paid orders can be retried.`);
  }

  return executeOrderProvisioning(order, options);
}
