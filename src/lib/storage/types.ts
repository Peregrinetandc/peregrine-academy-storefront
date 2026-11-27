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
  transitionStatusAtomic(
    orderId: string,
    expectedStatus: OrderStatus,
    targetStatus: OrderStatus,
    paymentProof?: { razorpayPaymentId?: string; razorpaySignature?: string }
  ): Promise<TransitionResult>;
  clearForTesting(): Promise<void>;
  getLiveCache?(): Map<string, StorefrontOrder>;
}

export interface SupabaseRepositoryConfig {
  supabaseUrl: string;
  serviceRoleKey: string;
  fetchFn?: typeof fetch;
}
