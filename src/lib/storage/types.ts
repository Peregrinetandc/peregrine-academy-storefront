import { type StorefrontOrder, type OrderStatus } from '../order-state-machine.ts';

export interface TransitionResult {
  success: boolean;
  order?: StorefrontOrder;
  error?: string;
}

export interface IOrderRepository {
  save(order: StorefrontOrder): Promise<StorefrontOrder>;
  get(orderId: string): Promise<StorefrontOrder | null>;
  findByRazorpayOrderId(rzpOrderId: string): Promise<StorefrontOrder | null>;
  findByOrderNumber(orderNumber: string): Promise<StorefrontOrder | null>;
  /** Paid orders (payment evidence present) for a customer email, newest first. */
  findPaidOrdersByEmail?(email: string): Promise<StorefrontOrder[]>;
  /** Order whose primary payment is this Razorpay payment id (refund accounting). */
  findByRazorpayPaymentId?(paymentId: string): Promise<StorefrontOrder | null>;
  /** pending_payment orders created in [createdAfter, createdBefore), oldest first (reconciliation sweep). */
  findPendingPaymentOrders?(createdBefore: Date, createdAfter: Date, limit: number): Promise<StorefrontOrder[]>;
  /** Orders with a payment id whose delivery is incomplete, last touched in [updatedAfter, updatedBefore), oldest first. */
  findUndeliveredPaidOrders?(updatedBefore: Date, updatedAfter: Date, limit: number): Promise<StorefrontOrder[]>;
  transitionStatusAtomic(
    orderId: string,
    expectedStatus: OrderStatus,
    targetStatus: OrderStatus,
    paymentProof?: { razorpayPaymentId?: string; razorpaySignature?: string }
  ): Promise<TransitionResult>;
  /**
   * Insert only when no order with this id exists (database primary key decides; concurrency-safe).
   * Returns the stored order and whether this call created it. Used for single-use owner UAT codes.
   */
  insertIfAbsent?(order: StorefrontOrder): Promise<{ inserted: boolean; order: StorefrontOrder }>;
  /**
   * Attach a gateway order id only to a draft that has none yet (compare-and-set). On failure returns
   * the current order so the caller can hand back the gateway order that was attached first.
   */
  attachGatewayOrderAtomic?(orderId: string, razorpayOrderId: string): Promise<{ success: boolean; order: StorefrontOrder | null }>;
  /**
   * Claim an interrupted draft for recovery: touch updated_at only if the order is still a draft without a
   * gateway order and was last updated before staleBefore. Exactly one concurrent caller gets the order back;
   * the others get null and must not create a gateway order.
   */
  leaseStaleDraft?(orderId: string, staleBefore: string): Promise<StorefrontOrder | null>;
  clearForTesting(): Promise<void>;
  getLiveCache?(): Map<string, StorefrontOrder>;
}

export interface SupabaseRepositoryConfig {
  supabaseUrl: string;
  serviceRoleKey: string;
  fetchFn?: typeof fetch;
}
