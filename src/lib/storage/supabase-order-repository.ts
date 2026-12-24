import { type StorefrontOrder, type OrderItem, type OrderStatus, canTransitionOrder } from '../order-state-machine.ts';
import { type IOrderRepository, type TransitionResult, type SupabaseRepositoryConfig } from './types.ts';

const DB_TIMEOUT_MS = 6000;

/**
 * Server-Side Supabase Order Repository
 * 
 * Interacts directly with PostgreSQL via Supabase PostgREST endpoints.
 * SECURITY: Requires service-role key exclusively; NEVER expose to client/browser.
 * Enforces database-level conditional atomic updates (CAS) for concurrent payment/webhook safety.
 */
export class SupabaseOrderRepository implements IOrderRepository {
  private supabaseUrl: string;
  private serviceRoleKey: string;
  private fetchFn: typeof fetch;

  constructor(config: SupabaseRepositoryConfig) {
    if (!config.supabaseUrl || !config.supabaseUrl.startsWith('http')) {
      throw new Error('[SupabaseOrderRepository] A valid supabaseUrl is required.');
    }
    if (!config.serviceRoleKey || config.serviceRoleKey.trim().length === 0) {
      throw new Error('[SupabaseOrderRepository] SUPABASE_SERVICE_ROLE_KEY or SUPABASE_SECRET_KEY is required for server repository.');
    }

    this.serviceRoleKey = config.serviceRoleKey.trim();

    // Defense-in-depth: If a JWT is provided, verify it is not an anon key
    if (this.serviceRoleKey.startsWith('ey') && this.serviceRoleKey.includes('.')) {
      try {
        const parts = this.serviceRoleKey.split('.');
        if (parts.length >= 2) {
          const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
          if (payload.role && (payload.role === 'anon' || payload.role === 'authenticated')) {
            throw new Error(
              `[SupabaseOrderRepository] SECURITY VIOLATION: Expected 'service_role' key, but received role '${payload.role}'. Anonymous keys are strictly forbidden for repository operations.`
            );
          }
        }
      } catch (err: any) {
        if (err.message.includes('SECURITY VIOLATION')) throw err;
        // Non-JWT test key (like in mock unit tests) is accepted
      }
    }

    this.supabaseUrl = config.supabaseUrl.replace(/\/+$/, '');
    this.fetchFn = config.fetchFn || ((url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(DB_TIMEOUT_MS) }));
  }

  private getHeaders(): Record<string, string> {
    return {
      'apikey': this.serviceRoleKey,
      'Authorization': `Bearer ${this.serviceRoleKey}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    };
  }

  /**
   * Maps internal StorefrontOrder to database row format.
   */
  private toDbRow(order: StorefrontOrder): Record<string, any> {
    return {
      id: order.id,
      order_number: order.orderNumber,
      customer_email: order.customerEmail.toLowerCase().trim(),
      customer_name: order.customerName.trim(),
      customer_phone: order.customerPhone?.trim() || null,
      sku: order.sku,
      amount_inr: order.amountInr,
      currency: order.currency || 'INR',
      status: order.status,
      razorpay_order_id: order.razorpayOrderId || null,
      razorpay_payment_id: order.razorpayPaymentId || null,
      razorpay_signature: order.razorpaySignature || null,
      metadata: order.metadata || {},
      ...(order.provisionedAt ? { provisioned_at: order.provisionedAt } : {}),
      created_at: order.createdAt || new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
  }

  /**
   * Maps database row with joined items to internal StorefrontOrder domain entity.
   */
  private toDomain(row: any): StorefrontOrder {
    const rawItems = row.storefront_order_items || [];
    const items: OrderItem[] = Array.isArray(rawItems)
      ? rawItems.map((item: any) => ({
          id: item.id,
          sku: item.sku,
          name: item.name,
          targetPlatform: item.target_platform,
          unitPriceInr: Number(item.unit_price_inr),
          quantity: item.quantity,
          provisioningStatus: item.provisioning_status,
          claimToken: item.claim_token || undefined,
          claimUrl: item.claim_url || undefined,
          externalRefId: item.external_ref_id || undefined,
          lastError: item.last_error || undefined,
          accessGrantedAt: item.access_granted_at || undefined,
          accessExpiresAt: item.access_expires_at || undefined,
          retryCount: item.retry_count || 0
        }))
      : [];

    return {
      id: row.id,
      orderNumber: row.order_number,
      customerEmail: row.customer_email,
      customerName: row.customer_name,
      customerPhone: row.customer_phone || undefined,
      sku: row.sku,
      items,
      amountInr: Number(row.amount_inr),
      currency: row.currency || 'INR',
      status: row.status,
      razorpayOrderId: row.razorpay_order_id || undefined,
      razorpayPaymentId: row.razorpay_payment_id || undefined,
      razorpaySignature: row.razorpay_signature || undefined,
      paymentVerifiedAt: row.payment_verified_at || undefined,
      provisionedAt: row.provisioned_at || undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      metadata: row.metadata || {}
    };
  }

  public async save(order: StorefrontOrder): Promise<StorefrontOrder> {
    const dbRow = this.toDbRow(order);
    
    // 1. Upsert Order Header
    const orderRes = await this.fetchFn(
      `${this.supabaseUrl}/rest/v1/storefront_orders`,
      {
        method: 'POST',
        headers: {
          ...this.getHeaders(),
          'Prefer': 'resolution=merge-duplicates,return=representation'
        },
        body: JSON.stringify(dbRow)
      }
    );

    if (!orderRes.ok) {
      const errText = await orderRes.text().catch(() => '');
      throw new Error(`[SupabaseOrderRepository] Failed to save order: HTTP ${orderRes.status} ${errText}`);
    }

    // 2. Upsert Order Line Items
    if (order.items && order.items.length > 0) {
      const itemRows = order.items.map(item => ({
        id: item.id,
        order_id: order.id,
        sku: item.sku,
        name: item.name,
        target_platform: item.targetPlatform,
        unit_price_inr: item.unitPriceInr,
        quantity: item.quantity,
        provisioning_status: item.provisioningStatus,
        claim_token: item.claimToken || null,
        claim_url: item.claimUrl || null,
        external_ref_id: item.externalRefId || null,
        last_error: item.lastError || null,
        access_granted_at: item.accessGrantedAt || null,
        retry_count: item.retryCount || 0,
        updated_at: new Date().toISOString()
      }));

      const itemsRes = await this.fetchFn(
        `${this.supabaseUrl}/rest/v1/storefront_order_items`,
        {
          method: 'POST',
          headers: {
            ...this.getHeaders(),
            'Prefer': 'resolution=merge-duplicates'
          },
          body: JSON.stringify(itemRows)
        }
      );

      if (!itemsRes.ok) {
        const itemErrText = await itemsRes.text().catch(() => '');
        // Compensation: mark order header as failed in DB so incomplete order is never left in pending/invalid state
        await this.fetchFn(
          `${this.supabaseUrl}/rest/v1/storefront_orders?id=eq.${encodeURIComponent(order.id)}`,
          {
            method: 'PATCH',
            headers: this.getHeaders(),
            body: JSON.stringify({
              status: 'failed',
              metadata: { ...(order.metadata || {}), save_error: 'Failed to persist order items', details: itemErrText }
            })
          }
        ).catch(() => {});
        throw new Error(`[SupabaseOrderRepository] Failed to save order items: HTTP ${itemsRes.status} ${itemErrText}`);
      }
    }

    return order;
  }

  /**
   * Attaches the Razorpay gateway order ID and transitions header status to pending_payment
   * in a single round-trip when line items were already persisted on draft save.
   */
  public async attachOrderHeader(order: StorefrontOrder): Promise<StorefrontOrder> {
    const res = await this.fetchFn(
      `${this.supabaseUrl}/rest/v1/storefront_orders`,
      {
        method: 'POST',
        headers: {
          ...this.getHeaders(),
          'Prefer': 'resolution=merge-duplicates,return=minimal'
        },
        body: JSON.stringify(this.toDbRow(order))
      }
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`[SupabaseOrderRepository] Failed to attach order header: HTTP ${res.status} ${errText}`);
    }
    return order;
  }

  public async get(orderId: string): Promise<StorefrontOrder | null> {
    const res = await this.fetchFn(
      `${this.supabaseUrl}/rest/v1/storefront_orders?id=eq.${encodeURIComponent(orderId)}&select=*,storefront_order_items(*)`,
      {
        method: 'GET',
        headers: this.getHeaders()
      }
    );

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`[SupabaseOrderRepository] Error fetching order ${orderId}: HTTP ${res.status} ${errText}`);
    }

    let data: any;
    try {
      data = await res.json();
    } catch {
      throw new Error(`[SupabaseOrderRepository] Malformed JSON response received from database: HTTP ${res.status}`);
    }
    if (!Array.isArray(data) || data.length === 0) {
      return null;
    }

    return this.toDomain(data[0]);
  }

  public async findByRazorpayOrderId(rzpOrderId: string): Promise<StorefrontOrder | null> {
    const res = await this.fetchFn(
      `${this.supabaseUrl}/rest/v1/storefront_orders?razorpay_order_id=eq.${encodeURIComponent(rzpOrderId)}&select=*,storefront_order_items(*)`,
      {
        method: 'GET',
        headers: this.getHeaders()
      }
    );

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`[SupabaseOrderRepository] Error looking up rzp order ${rzpOrderId}: HTTP ${res.status} ${errText}`);
    }

    let data: any;
    try {
      data = await res.json();
    } catch {
      throw new Error(`[SupabaseOrderRepository] Malformed JSON response received from database: HTTP ${res.status}`);
    }
    if (!Array.isArray(data) || data.length === 0) {
      return null;
    }

    return this.toDomain(data[0]);
  }

  public async findByRazorpayPaymentId(paymentId: string): Promise<StorefrontOrder | null> {
    const res = await this.fetchFn(
      `${this.supabaseUrl}/rest/v1/storefront_orders?razorpay_payment_id=eq.${encodeURIComponent(paymentId)}&select=*,storefront_order_items(*)&limit=1`,
      { method: 'GET', headers: this.getHeaders() }
    );
    if (!res.ok) {
      throw new Error(`[SupabaseOrderRepository] Error looking up order by payment id: HTTP ${res.status}`);
    }
    const data: any = await res.json().catch(() => []);
    return Array.isArray(data) && data.length > 0 ? this.toDomain(data[0]) : null;
  }

  public async findPendingPaymentOrders(createdBefore: Date, createdAfter: Date, limit: number): Promise<StorefrontOrder[]> {
    const q = [
      'status=eq.pending_payment',
      `created_at=lt.${encodeURIComponent(createdBefore.toISOString())}`,
      `created_at=gte.${encodeURIComponent(createdAfter.toISOString())}`,
      'razorpay_order_id=not.is.null',
      'select=*,storefront_order_items(*)',
      'order=created_at.asc',
      `limit=${Math.max(1, Math.min(100, Math.floor(limit)))}`
    ].join('&');
    const res = await this.fetchFn(`${this.supabaseUrl}/rest/v1/storefront_orders?${q}`, { method: 'GET', headers: this.getHeaders() });
    if (!res.ok) {
      throw new Error(`[SupabaseOrderRepository] Error listing pending orders: HTTP ${res.status}`);
    }
    const data: any = await res.json().catch(() => []);
    return Array.isArray(data) ? data.map((row: any) => this.toDomain(row)) : [];
  }

  public async findUndeliveredPaidOrders(updatedBefore: Date, updatedAfter: Date, limit: number): Promise<StorefrontOrder[]> {
    const q = [
      'status=in.(paid,failed,partially_provisioned)',
      'razorpay_payment_id=not.is.null',
      `updated_at=lt.${encodeURIComponent(updatedBefore.toISOString())}`,
      `updated_at=gte.${encodeURIComponent(updatedAfter.toISOString())}`,
      'select=*,storefront_order_items(*)',
      'order=updated_at.asc',
      `limit=${Math.max(1, Math.min(100, Math.floor(limit)))}`
    ].join('&');
    const res = await this.fetchFn(`${this.supabaseUrl}/rest/v1/storefront_orders?${q}`, { method: 'GET', headers: this.getHeaders() });
    if (!res.ok) throw new Error(`[SupabaseOrderRepository] Error listing undelivered orders: HTTP ${res.status}`);
    const data: any = await res.json().catch(() => []);
    return Array.isArray(data) ? data.map((row: any) => this.toDomain(row)) : [];
  }

  public async findPaidOrdersByEmail(email: string): Promise<StorefrontOrder[]> {
    const res = await this.fetchFn(
      `${this.supabaseUrl}/rest/v1/storefront_orders?customer_email=eq.${encodeURIComponent(email.trim().toLowerCase())}&razorpay_payment_id=not.is.null&select=*,storefront_order_items(*)&order=created_at.desc&limit=10`,
      { method: 'GET', headers: this.getHeaders() }
    );
    if (!res.ok) {
      throw new Error(`[SupabaseOrderRepository] Error looking up paid orders by email: HTTP ${res.status}`);
    }
    const data: any = await res.json().catch(() => []);
    return Array.isArray(data) ? data.map((row: any) => this.toDomain(row)) : [];
  }

  public async findByOrderNumber(orderNumber: string): Promise<StorefrontOrder | null> {
    const res = await this.fetchFn(
      `${this.supabaseUrl}/rest/v1/storefront_orders?order_number=eq.${encodeURIComponent(orderNumber)}&select=*,storefront_order_items(*)`,
      {
        method: 'GET',
        headers: this.getHeaders()
      }
    );

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`[SupabaseOrderRepository] Error looking up orderNumber ${orderNumber}: HTTP ${res.status} ${errText}`);
    }

    let data: any;
    try {
      data = await res.json();
    } catch {
      throw new Error(`[SupabaseOrderRepository] Malformed JSON response received from database: HTTP ${res.status}`);
    }
    if (!Array.isArray(data) || data.length === 0) {
      return null;
    }

    return this.toDomain(data[0]);
  }

  /**
   * Database-Level Atomic Compare-And-Swap (CAS) Status Transition
   * 
   * Validates state machine rules in application layer before database execution.
   * Uses conditional PostgREST update:
   *   PATCH /storefront_orders?id=eq.{id}&status=eq.{expectedStatus}
   * 
   * Guarantees that only ONE concurrent process (browser or webhook) can execute
   * the transition. The losing process receives an empty representation array,
   * indicating that status was already changed, preventing double-fulfillment.
   */
  public async transitionStatusAtomic(
    orderId: string,
    expectedStatus: OrderStatus,
    targetStatus: OrderStatus,
    paymentProof?: { razorpayPaymentId?: string; razorpaySignature?: string }
  ): Promise<TransitionResult> {
    // 1. Invariant: Prevent transition from 'failed' to 'draft' if payment evidence exists
    if (expectedStatus === 'failed' && targetStatus === 'draft') {
      const current = await this.get(orderId);
      if (current && (current.razorpayPaymentId || current.paymentVerifiedAt)) {
        return {
          success: false,
          error: `Cannot transition failed order to draft because payment proof exists (${current.razorpayPaymentId || 'verified'}). Reconcile payment or route to retry/refund.`
        };
      }
    }

    // 1b. Application-level state machine validation
    if (!canTransitionOrder(expectedStatus, targetStatus)) {
      return {
        success: false,
        error: `Illegal order state transition from '${expectedStatus}' to '${targetStatus}'`
      };
    }

    // 2. Transition to 'paid' strictly requires payment proof ID
    if (targetStatus === 'paid' && !paymentProof?.razorpayPaymentId) {
      return {
        success: false,
        error: 'Transition to paid strictly requires a valid razorpayPaymentId'
      };
    }

    const patchPayload: Record<string, any> = {
      status: targetStatus,
      updated_at: new Date().toISOString()
    };

    if (paymentProof?.razorpayPaymentId) {
      patchPayload.razorpay_payment_id = paymentProof.razorpayPaymentId;
    }
    if (paymentProof?.razorpaySignature) {
      patchPayload.razorpay_signature = paymentProof.razorpaySignature;
    }
    if (targetStatus === 'paid') {
      patchPayload.payment_verified_at = new Date().toISOString();
    }

    const patchUrl = `${this.supabaseUrl}/rest/v1/storefront_orders?id=eq.${encodeURIComponent(orderId)}&status=eq.${encodeURIComponent(expectedStatus)}&select=*,storefront_order_items(*)`;

    const res = await this.fetchFn(patchUrl, {
      method: 'PATCH',
      headers: {
        ...this.getHeaders(),
        'Prefer': 'return=representation'
      },
      body: JSON.stringify(patchPayload)
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return {
        success: false,
        error: `[SupabaseOrderRepository] Database transition failed: HTTP ${res.status} ${errText}`
      };
    }

    let data: any;
    try {
      data = await res.json();
    } catch {
      return {
        success: false,
        error: `[SupabaseOrderRepository] Malformed JSON response received from database on transition: HTTP ${res.status}`
      };
    }

    if (!Array.isArray(data)) {
      return {
        success: false,
        error: `[SupabaseOrderRepository] Unexpected response structure from database on status transition (expected array, got ${typeof data})`
      };
    }
    
    // If exactly 1 record was modified, atomic CAS succeeded!
    if (data.length === 1) {
      return {
        success: true,
        order: this.toDomain(data[0])
      };
    }

    // CAS failed: Either order did not exist, or status was already changed by a concurrent call
    const current = await this.get(orderId);
    if (!current) {
      return { success: false, error: `Order not found: ${orderId}` };
    }

    return {
      success: false,
      error: `Atomic CAS failed: expected status '${expectedStatus}', but current status is '${current.status}'`,
      order: current
    };
  }

  /**
   * INSERT ... ON CONFLICT (id) DO NOTHING via PostgREST (resolution=ignore-duplicates). The primary key
   * makes this safe under concurrency: exactly one caller gets the row back; the others see an empty
   * result and load the order that won.
   */
  public async insertIfAbsent(order: StorefrontOrder): Promise<{ inserted: boolean; order: StorefrontOrder }> {
    const res = await this.fetchFn(`${this.supabaseUrl}/rest/v1/storefront_orders`, {
      method: 'POST',
      headers: { ...this.getHeaders(), 'Prefer': 'resolution=ignore-duplicates,return=representation' },
      body: JSON.stringify(this.toDbRow(order))
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`[SupabaseOrderRepository] insertIfAbsent failed: HTTP ${res.status} ${errText}`);
    }
    const rows = await res.json().catch(() => null);
    if (Array.isArray(rows) && rows.length > 0) {
      // This call created the header; now write the line items (same upsert path as save()).
      const saved = await this.save(order);
      return { inserted: true, order: saved };
    }
    const existing = await this.get(order.id);
    if (!existing) throw new Error('[SupabaseOrderRepository] insertIfAbsent: conflict but no existing order found');
    return { inserted: false, order: existing };
  }

  /** PATCH only a draft without a gateway order (compare-and-set on status and razorpay_order_id). */
  public async attachGatewayOrderAtomic(orderId: string, razorpayOrderId: string): Promise<{ success: boolean; order: StorefrontOrder | null }> {
    const url = `${this.supabaseUrl}/rest/v1/storefront_orders?id=eq.${encodeURIComponent(orderId)}&status=eq.draft&razorpay_order_id=is.null&select=*,storefront_order_items(*)`;
    const res = await this.fetchFn(url, {
      method: 'PATCH',
      headers: { ...this.getHeaders(), 'Prefer': 'return=representation' },
      body: JSON.stringify({ razorpay_order_id: razorpayOrderId, status: 'pending_payment', updated_at: new Date().toISOString() })
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`[SupabaseOrderRepository] attachGatewayOrderAtomic failed: HTTP ${res.status} ${errText}`);
    }
    const rows = await res.json().catch(() => null);
    if (Array.isArray(rows) && rows.length === 1) return { success: true, order: this.toDomain(rows[0]) };
    return { success: false, order: await this.get(orderId) };
  }

  /** Conditional UPDATE: Postgres re-checks the WHERE clause on concurrent updates, so one caller wins. */
  public async leaseStaleDraft(orderId: string, staleBefore: string): Promise<StorefrontOrder | null> {
    const url = `${this.supabaseUrl}/rest/v1/storefront_orders?id=eq.${encodeURIComponent(orderId)}&status=eq.draft&razorpay_order_id=is.null&updated_at=lt.${encodeURIComponent(staleBefore)}&select=*,storefront_order_items(*)`;
    const res = await this.fetchFn(url, {
      method: 'PATCH',
      headers: { ...this.getHeaders(), 'Prefer': 'return=representation' },
      body: JSON.stringify({ updated_at: new Date().toISOString() })
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`[SupabaseOrderRepository] leaseStaleDraft failed: HTTP ${res.status} ${errText}`);
    }
    const rows = await res.json().catch(() => null);
    return Array.isArray(rows) && rows.length === 1 ? this.toDomain(rows[0]) : null;
  }

  public async clearForTesting(): Promise<void> {
    // Only permit clearing in test/mock environments
    if (process.env.NODE_ENV === 'production') {
      throw new Error('[SupabaseOrderRepository] clearForTesting is strictly forbidden in production.');
    }
    await this.fetchFn(`${this.supabaseUrl}/rest/v1/storefront_orders`, {
      method: 'DELETE',
      headers: this.getHeaders()
    }).catch(() => {});
  }
}
