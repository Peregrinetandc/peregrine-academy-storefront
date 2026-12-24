import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { type StorefrontOrder, type OrderStatus, transitionOrder } from '../order-state-machine.ts';
import { type IOrderRepository, type TransitionResult } from './types.ts';

// Netlify bundles the `api` function as CommonJS, where import.meta.url is empty.
const modulePath = fileURLToPath(import.meta.url || pathToFileURL(path.join(process.cwd(), 'order-repository.js')).href);
const moduleDir = path.dirname(modulePath);

// Root directory for local durable storage
const DATA_DIR = process.env.STOREFRONT_DATA_DIR || path.join(moduleDir, '../../../data');
const ORDERS_FILE = path.join(DATA_DIR, 'storefront-orders.json');

/**
 * Local Durable Order Repository with Atomic File Persistence and In-Memory Cache.
 * Prevents financial order data loss across process restarts in local dev and tests.
 */
export class LocalOrderRepository implements IOrderRepository {
  private cache: Map<string, StorefrontOrder> = new Map();
  private initialized: boolean = false;
  private activeDataDir: string = DATA_DIR;
  private activeOrdersFile: string = ORDERS_FILE;

  private ensureInitialized() {
    if (this.initialized) return;

    try {
      if (!fs.existsSync(this.activeDataDir)) {
        try {
          fs.mkdirSync(this.activeDataDir, { recursive: true });
        } catch (mkErr: any) {
          if (mkErr.code === 'EPERM') {
            this.activeDataDir = '/tmp/peregrine-academy-storefront-data';
            this.activeOrdersFile = path.join(this.activeDataDir, 'storefront-orders.json');
            fs.mkdirSync(this.activeDataDir, { recursive: true });
          } else {
            throw mkErr;
          }
        }
      }

      if (fs.existsSync(this.activeOrdersFile)) {
        const raw = fs.readFileSync(this.activeOrdersFile, 'utf8');
        if (raw.trim()) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            for (const order of parsed) {
              if (order && order.id) {
                this.cache.set(order.id, order);
              }
            }
          }
        }
      }
    } catch (err) {
      console.error('[order-repository] Failed to initialize storage from disk:', err);
    }

    this.initialized = true;
  }

  private persistToDisk() {
    try {
      if (!fs.existsSync(this.activeDataDir)) {
        fs.mkdirSync(this.activeDataDir, { recursive: true });
      }

      const ordersArray = Array.from(this.cache.values());
      const tempPath = `${this.activeOrdersFile}.tmp.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
      fs.writeFileSync(tempPath, JSON.stringify(ordersArray, null, 2), 'utf8');
      fs.renameSync(tempPath, this.activeOrdersFile); // Atomic replace
    } catch (err: any) {
      if (err.code === 'EPERM' && this.activeDataDir !== '/tmp/peregrine-academy-storefront-data') {
        this.activeDataDir = '/tmp/peregrine-academy-storefront-data';
        this.activeOrdersFile = path.join(this.activeDataDir, 'storefront-orders.json');
        this.persistToDisk();
        return;
      }
      console.error('[order-repository] Failed to persist orders to disk:', err);
    }
  }

  public getLiveCache(): Map<string, StorefrontOrder> {
    this.ensureInitialized();
    return this.cache;
  }

  public async save(order: StorefrontOrder): Promise<StorefrontOrder> {
    this.ensureInitialized();
    const updated = {
      ...order,
      updatedAt: new Date().toISOString()
    };
    this.cache.set(updated.id, updated);
    this.persistToDisk();
    return updated;
  }

  public async get(orderId: string): Promise<StorefrontOrder | null> {
    this.ensureInitialized();
    return this.cache.get(orderId) || null;
  }

  public async findByRazorpayOrderId(rzpOrderId: string): Promise<StorefrontOrder | null> {
    this.ensureInitialized();
    for (const order of this.cache.values()) {
      if (order.razorpayOrderId === rzpOrderId) {
        return order;
      }
    }
    return null;
  }

  public async findByRazorpayPaymentId(paymentId: string): Promise<StorefrontOrder | null> {
    this.ensureInitialized();
    for (const order of this.cache.values()) {
      if (order.razorpayPaymentId === paymentId) return order;
    }
    return null;
  }

  public async findPendingPaymentOrders(createdBefore: Date, createdAfter: Date, limit: number): Promise<StorefrontOrder[]> {
    this.ensureInitialized();
    return [...this.cache.values()]
      .filter((o) => o.status === 'pending_payment')
      .filter((o) => {
        const t = new Date(o.createdAt).getTime();
        return t < createdBefore.getTime() && t >= createdAfter.getTime();
      })
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
      .slice(0, limit);
  }

  public async findUndeliveredPaidOrders(updatedBefore: Date, updatedAfter: Date, limit: number): Promise<StorefrontOrder[]> {
    this.ensureInitialized();
    return [...this.cache.values()]
      .filter((o) => ['paid', 'failed', 'partially_provisioned'].includes(o.status) && !!o.razorpayPaymentId)
      .filter((o) => { const t = Date.parse(o.updatedAt); return t < updatedBefore.getTime() && t >= updatedAfter.getTime(); })
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
      .slice(0, limit);
  }

  public async findPaidOrdersByEmail(email: string): Promise<StorefrontOrder[]> {
    this.ensureInitialized();
    const target = email.trim().toLowerCase();
    return [...this.cache.values()]
      .filter(o => o.customerEmail === target && (o.razorpayPaymentId || o.paymentVerifiedAt))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  public async findByOrderNumber(orderNumber: string): Promise<StorefrontOrder | null> {
    this.ensureInitialized();
    for (const order of this.cache.values()) {
      if (order.orderNumber === orderNumber) {
        return order;
      }
    }
    return null;
  }

  /**
   * Atomic Compare-And-Swap (CAS) transition to prevent concurrent race conditions
   * (e.g. simultaneous browser redirect and webhook delivery).
   */
  public async transitionStatusAtomic(
    orderId: string,
    expectedStatus: OrderStatus,
    targetStatus: OrderStatus,
    paymentProof?: { razorpayPaymentId?: string; razorpaySignature?: string }
  ): Promise<{ success: boolean; order?: StorefrontOrder; error?: string }> {
    this.ensureInitialized();
    const current = this.cache.get(orderId);
    if (!current) {
      return { success: false, error: `Order not found: ${orderId}` };
    }

    if (current.status !== expectedStatus) {
      return {
        success: false,
        error: `Atomic CAS failed: expected status '${expectedStatus}', but current status is '${current.status}'`,
        order: current
      };
    }

    if (paymentProof) {
      if (paymentProof.razorpayPaymentId) current.razorpayPaymentId = paymentProof.razorpayPaymentId;
      if (paymentProof.razorpaySignature) current.razorpaySignature = paymentProof.razorpaySignature;
    }

    try {
      const updated = transitionOrder(current, targetStatus);
      this.cache.set(updated.id, updated);
      this.persistToDisk();
      return { success: true, order: updated };
    } catch (err: any) {
      return { success: false, error: err.message, order: current };
    }
  }

  public async insertIfAbsent(order: StorefrontOrder): Promise<{ inserted: boolean; order: StorefrontOrder }> {
    this.ensureInitialized();
    const current = this.cache.get(order.id);
    if (current) return { inserted: false, order: current };
    const stored = { ...order, updatedAt: new Date().toISOString() };
    this.cache.set(stored.id, stored);
    this.persistToDisk();
    return { inserted: true, order: stored };
  }

  public async attachGatewayOrderAtomic(orderId: string, razorpayOrderId: string): Promise<{ success: boolean; order: StorefrontOrder | null }> {
    this.ensureInitialized();
    const current = this.cache.get(orderId);
    if (!current || current.status !== 'draft' || current.razorpayOrderId) return { success: false, order: current || null };
    const updated = { ...current, razorpayOrderId, status: 'pending_payment' as OrderStatus, updatedAt: new Date().toISOString() };
    this.cache.set(orderId, updated);
    this.persistToDisk();
    return { success: true, order: updated };
  }

  public async leaseStaleDraft(orderId: string, staleBefore: string): Promise<StorefrontOrder | null> {
    this.ensureInitialized();
    const current = this.cache.get(orderId);
    const last = Date.parse(current?.updatedAt || current?.createdAt || '');
    if (!current || current.status !== 'draft' || current.razorpayOrderId || !(last < Date.parse(staleBefore))) return null;
    const leased = { ...current, updatedAt: new Date().toISOString() };
    this.cache.set(orderId, leased);
    this.persistToDisk();
    return leased;
  }

  public async clearForTesting(): Promise<void> {
    this.ensureInitialized();
    this.cache.clear();
    try {
      if (fs.existsSync(this.activeOrdersFile)) {
        fs.unlinkSync(this.activeOrdersFile);
      }
    } catch {
      // Ignore in tests
    }
  }
}

export const orderRepository = new LocalOrderRepository();
