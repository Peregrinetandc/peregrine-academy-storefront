import crypto from 'node:crypto';
import { PRODUCT_CATALOG, readerAccessTerms } from '../config/products.ts';
import { automaticPublicOffer, resolvePromotion, type PromotionResult } from '../config/promotions.ts';
import { type StorefrontOrder, type OrderItem, transitionOrder } from '../lib/order-state-machine.ts';
import {
  verifyRazorpayPaymentSignature,
  verifyRazorpayWebhookSignature,
  createRazorpayOrder,
  findRazorpayOrdersByReceipt,
  fetchRazorpayPayment,
  captureRazorpayPayment,
  fetchRazorpayOrderPayments,
  fetchRazorpayOrder,
  type RazorpayOrderResponse
} from '../lib/razorpay.ts';
import {
  executeOrderProvisioning,
  isInterruptedPaidOrder, retryOrderProvisioning,
  type ProvisioningOptions
} from '../lib/provisioning/orchestrator.ts';
import { orderRepository, LocalOrderRepository } from '../lib/storage/order-repository.ts';
import { SupabaseOrderRepository } from '../lib/storage/supabase-order-repository.ts';
import { type IOrderRepository } from '../lib/storage/types.ts';
import { LEAD_REF, reportRefund, reportVerifiedPurchase } from '../lib/conversions.ts';
import { checkEnvironmentIsolation, deploymentTier, isHostedEnvironment, isLiveEnvironment, resolveServiceUrl, salesEnabled, SALES_PAUSED_MESSAGE, unavailableSkus, PRODUCT_UNAVAILABLE_MESSAGE } from '../lib/environment.ts';
import { notifyOrderOutcome, sendEmail, buildOrderEmail, isEmailConfigured } from '../lib/email.ts';
import { ownerUatAllows } from '../lib/owner-uat.ts';
import { applyRefund, findOwnershipConflict, recordDuplicatePayment } from '../lib/payment-ledger.ts';
import { confirmCourseSalesReady, liveUnavailability } from '../lib/provisioning/lms-health.ts';
import { toPaise } from '../lib/money.ts';
import { revokeRefundedOrder } from '../lib/provisioning/revocation.ts';

// Live in-memory cache view backed durably by LocalOrderRepository / disk
export const memoryOrderLedger = orderRepository.getLiveCache();

let activeRepoOverride: IOrderRepository | null = null;

export function setOrderRepositoryForTesting(repo: IOrderRepository | null) {
  activeRepoOverride = repo;
}

let activeVerifyConfigOverride: Partial<OrderApiConfig> | null = null;

export function setVerifyConfigForTesting(config: Partial<OrderApiConfig> | null) {
  if (isProductionEnvironment()) {
    throw new Error('[Orders API] setVerifyConfigForTesting is strictly forbidden in production.');
  }
  activeVerifyConfigOverride = config;
}

export function isProductionEnvironment(): boolean {
  return isHostedEnvironment();
}

/** True only for the live deployment context, not Netlify/Vercel previews. */
export function isLivePaymentEnvironment(): boolean {
  return isLiveEnvironment();
}

export function getActiveOrderRepository(): IOrderRepository {
  if (activeRepoOverride) return activeRepoOverride;
  const supabaseUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;
  // A preview/branch deploy that is not declared as isolated staging (or that points at a known
  // production database) is production-connected: refuse all order reads and writes there.
  if (deploymentTier() === 'staging') {
    const isolation = checkEnvironmentIsolation(process.env, supabaseUrl);
    if (!isolation.ok) {
      throw new Error(`[Isolation] ${isolation.error}`);
    }
  }
  if (supabaseUrl && serviceRoleKey && !serviceRoleKey.startsWith('mock_')) {
    return new SupabaseOrderRepository({ supabaseUrl, serviceRoleKey });
  }
  const isProd = isProductionEnvironment();
  if (isProd) {
    throw new Error(
      '[Storage] PRODUCTION SAFETY BLOCKER: Missing mandatory database credentials. ' +
      'SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_SECRET_KEY) must be configured in production. ' +
      'Silent fallback to ephemeral /tmp storage is strictly forbidden for real payments.'
    );
  }
  return orderRepository;
}

export interface CreateOrderRequest {
  sku: string;
  customerEmail: string;
  customerName: string;
  customerPhone?: string;
  /** Optional offer code. The server alone decides the price; any client amount is ignored. */
  promoCode?: string;
  metadata?: Record<string, any>;
}

export interface VerifyPaymentRequest {
  /** Visitor's measurement consent at payment completion ('granted' | 'denied' | 'unset'). */
  consent?: string;
  orderId: string;
  razorpayOrderId: string;
  razorpayPaymentId: string;
  razorpaySignature: string;
}

export interface OrderApiConfig {
  razorpayKeyId?: string;
  razorpayKeySecret?: string;
  webhookSecret?: string;
  allowUnreadyForTesting?: boolean;
  allowPausedBundleForTesting?: boolean;
  /** Request header value; checked against server settings in ownerUatAllows. */
  ownerUatCode?: string | null;
  /** Request header value; used only for consented ad measurement. */
  userAgent?: string | null;
  allowTestMockSignature?: boolean;
  skipGatewayFetch?: boolean;
  fetchFn?: typeof fetch;
  provisioningOptions?: ProvisioningOptions;
}

/** Razorpay fee and GST on the fee, in paise, for profitability reporting. */
export function extractGatewayFinancials(payment: any): Record<string, unknown> {
  return {
    fee_paise: typeof payment?.fee === 'number' ? payment.fee : null,
    tax_paise: typeof payment?.tax === 'number' ? payment.tax : null,
    method: typeof payment?.method === 'string' ? payment.method.slice(0, 30) : null,
    international: typeof payment?.international === 'boolean' ? payment.international : null
  };
}

const ATTRIBUTION_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'gclid', 'fbclid', 'gbraid', 'wbraid', 'fbp', 'fbc', 'landing_page', 'referrer', 'consent'] as const;

/** Accepts only known marketing-attribution keys from the client, truncated. */
export function sanitizeAttribution(input: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input || typeof input !== 'object') return out;
  for (const key of ATTRIBUTION_KEYS) {
    const v = (input as Record<string, unknown>)[key];
    if (typeof v === 'string' && v.trim()) out[key] = v.trim().slice(0, 200);
  }
  const ref = (input as Record<string, unknown>).lead_ref;
  if (typeof ref === 'string' && LEAD_REF.test(ref)) out.lead_ref = ref;
  return out;
}

/** The user agent is an advertising identifier here: recorded only when the visitor allowed measurement. */
function withUserAgent(a: Record<string, string>, userAgent?: string | null): Record<string, string> {
  return a.consent === 'granted' && userAgent ? { ...a, client_user_agent: userAgent.slice(0, 400) } : a;
}

function pickConsent(a: Record<string, string>): Record<string, string> {
  return a.consent ? { consent: a.consent } : {};
}

export function resolveProvisioningOptions(config?: OrderApiConfig): ProvisioningOptions {
  if (config?.provisioningOptions) return config.provisioningOptions;
  const isProd = isProductionEnvironment();
  return {
    lmsApiUrl: process.env.LMS_API_URL || 'https://learn.peregrineacademy.in',
    lmsApiKey: process.env.LMS_API_KEY,
    readerApiUrl: process.env.READER_API_URL || 'https://arabic.peregrineacademy.in',
    handoffSecret: process.env.BUNDLE_HANDOFF_SECRET,
    aiasApiUrl: process.env.AIAS_API_URL,
    aiasSecret: process.env.AIAS_SECRET,
    // Simulation is opt-in for local development only; adapters additionally refuse it in any hosted runtime.
    simulate: !isProd && process.env.STOREFRONT_SIMULATE_FULFILLMENT === 'true'
  };
}

/**
 * Creates a new order in pending_payment status with authoritative server-calculated pricing.
 * Integrates with Razorpay Orders API server-to-server.
 * Enforces fail-closed commercial safety while the three-product bundle is paused.
 */
export const CHECKOUT_UNAVAILABLE_MESSAGE =
  'Checkout is temporarily unavailable. You have not been charged. Please try again in a few minutes.';

/** Operator log with the network cause (e.g. ENOTFOUND for a paused database); never sent to customers. */
function logCheckoutFailure(stage: string, orderNumber: string, err: any): void {
  const cause = err?.cause?.code || err?.cause?.message || '';
  console.error(`[Orders API] checkout failed at ${stage} order=${orderNumber} error=${err?.message || 'unknown'}${cause ? ` cause=${cause}` : ''}`);
}

function checkoutUnavailable() {
  return { success: false as const, code: 'CHECKOUT_UNAVAILABLE' as const, error: CHECKOUT_UNAVAILABLE_MESSAGE, order: null as any, razorpayOrderId: '' };
}

/** Order identity derived from the owner code (never stored or logged in clear): one code, one order. */
function ownerUatOrderKey(code: string): { orderId: string; suffix: string } {
  const h = crypto.createHash('sha256').update(`peregrine-owner-uat-order:${code.trim()}`).digest('hex');
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  const orderId = `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
  return { orderId, suffix: h.slice(32, 40).toUpperCase() };
}

const OWNER_DRAFT_RECOVERY_MS = 2 * 60 * 1000;

function ownerPreparing() {
  return {
    success: false, code: 'OWNER_ORDER_PREPARING' as const, order: null as any, razorpayOrderId: '',
    error: 'Your owner test order is being prepared. Please wait a minute and press Proceed again.'
  };
}

/**
 * What to answer when the owner code's order already exists. Returns null only for a stale draft
 * without a gateway order (interrupted checkout), which the caller then completes.
 */
function ownerReplay(prior: StorefrontOrder, keyId: string | undefined): any {
  if (prior.status === 'pending_payment' && prior.razorpayOrderId) {
    return {
      success: true, replayed: true, order: prior, razorpayOrderId: prior.razorpayOrderId,
      razorpayKeyId: keyId || (isProductionEnvironment() ? '' : 'rzp_test_placeholder'),
      amountInSubunits: toPaise(prior.amountInr), currency: prior.currency || 'INR',
      testMode: (prior.metadata as any)?.paymentMode === 'test'
    };
  }
  if (prior.status === 'draft' && !prior.razorpayOrderId) {
    const age = Date.now() - Date.parse(prior.updatedAt || prior.createdAt || '');
    return Number.isFinite(age) && age >= OWNER_DRAFT_RECOVERY_MS ? null : ownerPreparing();
  }
  return {
    success: false, code: 'OWNER_CODE_USED' as const, order: null as any, razorpayOrderId: '',
    error: 'This owner test code has already been used. Create a new code for another test.'
  };
}

export async function handleCreateOrder(
  req: CreateOrderRequest,
  config?: OrderApiConfig
): Promise<{
  success: boolean;
  order: StorefrontOrder;
  razorpayOrderId: string;
  razorpayKeyId?: string;
  amountInSubunits?: number;
  currency?: string;
  testMode?: boolean;
  isPaused?: boolean;
  salesPaused?: boolean;
  code?: 'SALES_PAUSED' | 'PRODUCT_UNAVAILABLE' | 'ALREADY_PURCHASED' | 'DELIVERY_PENDING' | 'CHECKOUT_UNAVAILABLE' | 'OWNER_CODE_USED' | 'OWNER_ORDER_PREPARING'
    | 'PROMO_INVALID' | 'PROMO_DISABLED' | 'PROMO_EXPIRED' | 'PROMO_NOT_STARTED' | 'PROMO_WRONG_PRODUCT' | 'PROMO_ALREADY_USED';
  error?: string;
  replayed?: boolean;
}> {
  // Sales kill switch (STOREFRONT_SALES_ENABLED). Enforced here, so every hosting entry point
  // (Netlify functions, Vercel API, local server, direct function URLs) is covered. Only new
  // checkouts stop: verification, webhooks, reconciliation, recovery and admin retry continue.
  if (!salesEnabled() && !ownerUatAllows({ code: config?.ownerUatCode, sku: req.sku, customerEmail: req.customerEmail })) {
    return { success: false, salesPaused: true, code: 'SALES_PAUSED', error: SALES_PAUSED_MESSAGE, order: null as any, razorpayOrderId: '' };
  }
  // Per-product availability (STOREFRONT_UNAVAILABLE_SKUS): refuse new checkouts for products that cannot be delivered now.
  if (unavailableSkus().includes(String(req.sku || ''))) {
    return { success: false, code: 'PRODUCT_UNAVAILABLE', error: PRODUCT_UNAVAILABLE_MESSAGE, order: null as any, razorpayOrderId: '' };
  }
  // Reaching here while sales are paused means ownerUatAllows() accepted the code: single-use owner path.
  const ownerUatRedemption = !salesEnabled();
  const isolation = checkEnvironmentIsolation(process.env, process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL);
  if (!isolation.ok) {
    console.error(`[Orders API] checkout refused: ${isolation.error}`);
    return { success: false, error: 'Checkout is not available in this environment.', order: null as any, razorpayOrderId: '' };
  }

  if (!req.customerEmail || !req.customerEmail.includes('@')) {
    return { success: false, error: 'Valid customer email is required', order: null as any, razorpayOrderId: '' };
  }
  if (!req.customerName || req.customerName.trim().length === 0) {
    return { success: false, error: 'Customer name is required', order: null as any, razorpayOrderId: '' };
  }

  const catalogItem = Object.values(PRODUCT_CATALOG).find(p => p.sku === req.sku);
  if (!catalogItem) {
    return { success: false, error: `Invalid SKU: ${req.sku}`, order: null as any, razorpayOrderId: '' };
  }

  // Commercial Safety Gate: Check if product or bundle is explicitly paused
  if (catalogItem.isBundlePaused && !config?.allowPausedBundleForTesting) {
    return {
      success: false,
      error: catalogItem.pauseNotice || 'Checkout for this package is currently paused.',
      order: null as any,
      razorpayOrderId: '',
      isPaused: true
    };
  }

  // Safety Gate for unready products
  if (!catalogItem.isLaunchReady && !config?.allowUnreadyForTesting && !config?.allowPausedBundleForTesting) {
    return {
      success: false,
      error: catalogItem.termsPendingNotice || `Product ${catalogItem.name} is not launch-ready. Checkout is disabled.`,
      order: null as any,
      razorpayOrderId: ''
    };
  }

  // Offer pricing is resolved on the server from the code alone. An invalid or expired code is refused
  // outright: it never silently falls back to the regular price.
  let promo: Extract<PromotionResult, { ok: true }> | null = null;
  if (typeof req.promoCode === 'string' && req.promoCode.trim()) {
    if (ownerUatRedemption) {
      return { success: false, code: 'PROMO_INVALID', error: 'Offer codes cannot be combined with an owner test order.', order: null as any, razorpayOrderId: '' };
    }
    const resolved = resolvePromotion(req.promoCode, catalogItem.sku);
    if (!resolved.ok) {
      return { success: false, code: resolved.code, error: resolved.error, order: null as any, razorpayOrderId: '' };
    }
    promo = resolved;
  } else if (!ownerUatRedemption) {
    promo = automaticPublicOffer(catalogItem.sku);
  }
  const payableInr = promo ? promo.payableInr : catalogItem.priceInr;

  const ownerKey = ownerUatRedemption ? ownerUatOrderKey(String(config?.ownerUatCode || '')) : null;
  const orderId = ownerKey ? ownerKey.orderId : crypto.randomUUID();
  const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const randomSuffix = ownerKey ? ownerKey.suffix : crypto.randomBytes(3).toString('hex').toUpperCase();
  const orderNumber = ownerKey ? `PRGN-UAT-${ownerKey.suffix}` : `PRGN-${dateStr}-${randomSuffix}`;

  // Build line items based on SKU
  const items: OrderItem[] = [];
  if (catalogItem.isBundle && catalogItem.includedSkus) {
    for (const subSku of catalogItem.includedSkus) {
      const subItem = Object.values(PRODUCT_CATALOG).find(p => p.sku === subSku);
      if (subItem) {
        let platform: 'LMS' | 'BOOK_READER' | 'AIAS' = 'LMS';
        if (subSku === 'SKU_BOOK_KHALIJI_STORIES') platform = 'BOOK_READER';
        else if (subSku === 'SKU_AIAS_TUTOR_PASS') platform = 'AIAS';

        let unitPriceInr = subItem.priceInr;
        if (subSku === 'SKU_AIAS_TUTOR_PASS') {
          unitPriceInr = 0; // FREE for first month in package
        }

        items.push({
          id: crypto.randomUUID(),
          sku: subItem.sku,
          name: subItem.name,
          targetPlatform: platform,
          unitPriceInr,
          quantity: 1,
          provisioningStatus: 'pending',
          retryCount: 0
        });
      }
    }
  } else {
    let platform: 'LMS' | 'BOOK_READER' | 'AIAS' = 'LMS';
    if (catalogItem.sku === 'SKU_BOOK_KHALIJI_STORIES') platform = 'BOOK_READER';
    else if (catalogItem.sku === 'SKU_AIAS_TUTOR_PASS') platform = 'AIAS';

    items.push({
      id: crypto.randomUUID(),
      sku: catalogItem.sku,
      name: catalogItem.name,
      targetPlatform: platform,
      unitPriceInr: payableInr,
      quantity: 1,
      provisioningStatus: 'pending',
      retryCount: 0
    });
  }

  // Accidental repeat purchases: refuse to create a second payment when this email already owns
  // everything in the selection, or an earlier payment for the same product is still being delivered.
  let repo: IOrderRepository;
  let existing: StorefrontOrder[] = [];
  try {
    repo = getActiveOrderRepository();
    if (typeof (repo as any).findPaidOrdersByEmail === 'function') {
      existing = await (repo as any).findPaidOrdersByEmail(req.customerEmail.trim().toLowerCase());
    }
  } catch (err: any) {
    logCheckoutFailure('database-read', orderNumber, err);
    return checkoutUnavailable();
  }
  {
    const conflict = findOwnershipConflict(existing, items.map((i) => i.targetPlatform), catalogItem.sku);
    if (conflict.kind === 'owned') {
      return { success: false, code: 'ALREADY_PURCHASED', error: conflict.message, order: null as any, razorpayOrderId: '' };
    }
    if (conflict.kind === 'delivery_pending') {
      return { success: false, code: 'DELIVERY_PENDING', error: conflict.message, order: null as any, razorpayOrderId: '' };
    }
    if (promo?.promotion.oncePerCustomer && existing.some((o) => (o.metadata as any)?.promotion?.code === promo!.promotion.code)) {
      return { success: false, code: 'PROMO_ALREADY_USED', error: 'This student offer has already been used with this email address. You have not been charged.', order: null as any, razorpayOrderId: '' };
    }
  }

  const keyId = config?.razorpayKeyId || process.env.RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID;
  const keySecret = config?.razorpayKeySecret || process.env.RAZORPAY_KEY_SECRET;
  const amountInSubunits = toPaise(payableInr);
  let razorpayOrderId = '';
  let isTestMode = false;

  // Keep test and live Razorpay credentials in separate deployment contexts.
  // Vercel/Netlify previews may use test keys, while production must use live keys.
  if (amountInSubunits > 0 && keyId && keySecret) {
    const isTestKey = keyId.startsWith('rzp_test_');
    const isLiveKey = keyId.startsWith('rzp_live_');
    if ((isLivePaymentEnvironment() && !isLiveKey) || (!isLivePaymentEnvironment() && !isTestKey)) {
      return {
        success: false,
        error: isLivePaymentEnvironment()
          ? 'Production requires a Razorpay live key (rzp_live_).'
          : 'Non-production deployments require a Razorpay test key (rzp_test_).',
        order: null as any,
        razorpayOrderId: ''
      };
    }
    isTestMode = isTestKey;
  }

  // Do not accept money in hosted environments until every purchased entitlement
  // has a real server-to-server integration configured.
  if (isProductionEnvironment()) {
    const provisioning = resolveProvisioningOptions(config);
    const requiresLms = items.some(item => item.targetPlatform === 'LMS');
    const requiresReader = items.some(item => item.targetPlatform === 'BOOK_READER');
    const requiresAias = items.some(item => item.targetPlatform === 'AIAS');
    if (requiresLms && !provisioning.lmsApiKey) {
      return {
        success: false,
        error: 'LMS enrollment is not configured for production checkout.',
        order: null as any,
        razorpayOrderId: ''
      };
    }
    // Never take money when delivery would cross environments (staging -> production services or
    // production -> staging services). Misconfiguration stops checkout before any payment.
    const lmsTarget = requiresLms ? resolveServiceUrl('lms', process.env.LMS_API_URL) : null;
    const readerTarget = requiresReader ? resolveServiceUrl('reader', process.env.READER_API_URL) : null;
    for (const target of [lmsTarget, readerTarget]) {
      if (target && !target.ok) {
        console.error(`[Orders API] checkout refused: ${target.error}`);
        return {
          success: false,
          error: 'Checkout is not configured for this environment. Please try again later.',
          order: null as any,
          razorpayOrderId: ''
        };
      }
    }
    // The LMS has had repeated outages. Confirm it can enrol this buyer right now, before any payment is possible.
    const course = lmsTarget?.ok ? await confirmCourseSalesReady(lmsTarget.url, provisioning.lmsApiKey, config?.fetchFn) : null;
    if (course && !course.ready) {
      console.error(`[Orders API] checkout refused: course not ready (${course.reason}) order=${orderNumber}`);
      return { success: false, code: 'PRODUCT_UNAVAILABLE', error: PRODUCT_UNAVAILABLE_MESSAGE, order: null as any, razorpayOrderId: '' };
    }
    if (requiresReader && !provisioning.handoffSecret) {
      return {
        success: false,
        error: 'Reader access is not configured for production checkout.',
        order: null as any,
        razorpayOrderId: ''
      };
    }
    if (requiresAias) {
      return {
        success: false,
        error: 'AI speaking partner checkout is not available for production purchases.',
        order: null as any,
        razorpayOrderId: ''
      };
    }
  }

  // Fail closed in production if gateway credentials are missing
  if (amountInSubunits > 0 && (!keyId || !keySecret) && isProductionEnvironment()) {
    return {
      success: false,
      error: 'Razorpay payment gateway credentials are not configured in production.',
      order: null as any,
      razorpayOrderId: ''
    };
  }

  // Single-use owner code: the order id is derived from the code, so the code can create at most one
  // order. Retries get that same order back; a used code is refused; an interrupted draft is recovered.
  let recoveredDraft: StorefrontOrder | null = null;
  if (ownerUatRedemption) {
    if (typeof repo.insertIfAbsent !== 'function' || typeof repo.attachGatewayOrderAtomic !== 'function' || typeof repo.leaseStaleDraft !== 'function') {
      console.error('[Orders API] owner checkout refused: repository lacks atomic single-use support');
      return checkoutUnavailable();
    }
    let prior: StorefrontOrder | null = null;
    try { prior = await repo.get(orderId); } catch (err: any) { logCheckoutFailure('owner-read', orderNumber, err); return checkoutUnavailable(); }
    if (prior) {
      const outcome = ownerReplay(prior, keyId);
      if (outcome) return outcome;
      // Stale draft without a gateway order. Lease it first, so only one concurrent recovery ever
      // reaches the payment gateway; the others wait and then get the order the winner attached.
      let leased: StorefrontOrder | null = null;
      try {
        leased = await repo.leaseStaleDraft!(orderId, new Date(Date.now() - OWNER_DRAFT_RECOVERY_MS).toISOString());
      } catch (err: any) { logCheckoutFailure('owner-lease', orderNumber, err); return checkoutUnavailable(); }
      if (!leased) return ownerPreparing();
      // A draft interrupted between the order insert and the line-item write would be payable but
      // deliver nothing. Recover only a draft that is complete for this product; otherwise fail closed
      // (manual reconciliation), never charge for it.
      const want = items.map((i) => i.sku).sort().join(',');
      const have = (leased.items || []).map((i) => i.sku).sort().join(',');
      if (!want || have !== want || leased.sku !== catalogItem.sku || leased.amountInr !== catalogItem.priceInr) {
        logCheckoutFailure('owner-recovery incomplete draft', orderNumber, new Error(`items ${have || 'none'} expected ${want}`));
        return checkoutUnavailable();
      }
      recoveredDraft = leased;
    }
  }

  const order: StorefrontOrder = recoveredDraft ? recoveredDraft : {
    id: orderId,
    orderNumber,
    customerEmail: req.customerEmail.trim().toLowerCase(),
    customerName: req.customerName.trim(),
    customerPhone: req.customerPhone?.trim(),
    sku: catalogItem.sku,
    items,
    amountInr: payableInr,
    currency: 'INR',
    status: 'draft',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    metadata: {
      ...(items.some((i) => i.targetPlatform === 'BOOK_READER') ? { readerAccess: readerAccessTerms() } : {}),
      // Client input is never trusted for internal flags: only known attribution keys are stored.
      // Offer orders carry the offer's own attribution (consent kept), never client ad identifiers.
      attribution: withUserAgent(promo && !promo.promotion.keepClientAttribution
        ? { ...promo.promotion.attribution, ...pickConsent(sanitizeAttribution((req as any).attribution ?? (req.metadata as any)?.attribution)) }
        : promo
        ? { ...sanitizeAttribution((req as any).attribution ?? (req.metadata as any)?.attribution), ...promo.promotion.attribution }
        : sanitizeAttribution((req as any).attribution ?? (req.metadata as any)?.attribution), config?.userAgent),
      ...(promo ? {
        promotion: {
          campaign: promo.promotion.campaign,
          code: promo.promotion.code,
          originalPriceInr: promo.originalPriceInr,
          discountInr: promo.discountInr,
          payableInr: promo.payableInr
        }
      } : {}),
      allowPausedBundleForTesting: Boolean(config?.allowPausedBundleForTesting),
      // Recorded so reports can exclude Razorpay test-mode orders and staging data.
      paymentMode: isTestMode ? 'test' : 'live',
      environment: deploymentTier(),
      ...(ownerUatRedemption ? { ownerUat: true } : {})
    }
  };

  // Write the order BEFORE touching the payment gateway. A paused, unreachable or read-only database
  // stops checkout here, so no gateway order is ever created that we cannot record.
  if (ownerUatRedemption && !recoveredDraft) {
    try {
      const claimed = await repo.insertIfAbsent!(order);
      if (!claimed.inserted) {
        // A concurrent request redeemed this code first: answer with that order, never a second one.
        const outcome = ownerReplay(claimed.order, keyId);
        if (outcome) return outcome;
        return ownerPreparing();
      }
    } catch (err: any) {
      logCheckoutFailure('owner-claim', orderNumber, err);
      return checkoutUnavailable();
    }
  } else if (!recoveredDraft) {
    try {
      await repo.save(order);
    } catch (err: any) {
      logCheckoutFailure('database-write', orderNumber, err);
      return checkoutUnavailable();
    }
  }

  // Real server-to-server Razorpay order creation (only for positive amount charges)
  if (amountInSubunits > 0 && keyId && keySecret && !keyId.startsWith('rzp_test_placeholder')) {
    // Recovering an interrupted owner draft: an earlier attempt may have created the gateway order and
    // then lost the response or failed to attach it. Reuse that order; never create a second one.
    let reusedGatewayOrderId = '';
    if (recoveredDraft) {
      try {
        const found = await findRazorpayOrdersByReceipt({ receipt: order.orderNumber, keyId, keySecret, fetchFn: config?.fetchFn });
        const matching = found.filter((o) => o.amount === amountInSubunits && o.currency === 'INR'
          && String(o.notes?.storefront_order_id || '') === order.id);
        if (found.length > 1 || found.length !== matching.length) {
          logCheckoutFailure('owner-gateway-lookup ambiguous', orderNumber, new Error(`${found.length} gateway orders for receipt`));
          return checkoutUnavailable();
        }
        if (matching.length === 1) reusedGatewayOrderId = matching[0].id;
      } catch (err: any) {
        logCheckoutFailure('owner-gateway-lookup', orderNumber, err);
        return checkoutUnavailable();
      }
    }
    if (reusedGatewayOrderId) {
      razorpayOrderId = reusedGatewayOrderId;
    } else try {
      const rzpOrder: RazorpayOrderResponse = await createRazorpayOrder({
        amountInSubunits,
        currency: 'INR',
        receipt: orderNumber,
        notes: {
          storefront_order_id: orderId,
          sku: catalogItem.sku,
          customer_email: req.customerEmail.trim().toLowerCase(),
          ...(promo ? { campaign: promo.promotion.campaign, promo_code: promo.promotion.code } : {})
        },
        keyId,
        keySecret,
        fetchFn: config?.fetchFn
      });
      razorpayOrderId = rzpOrder.id;
    } catch (err: any) {
      // The draft row stays behind (no gateway id, never payable) as evidence of the attempt.
      logCheckoutFailure('gateway-order', orderNumber, err);
      return checkoutUnavailable();
    }
  } else if (amountInSubunits === 0) {
    // Zero-amount free activation
    razorpayOrderId = `order_free_${randomSuffix.toLowerCase()}_${Date.now().toString().slice(-6)}`;
  } else {
    // Local development fallback
    isTestMode = true;
    razorpayOrderId = `order_test_${randomSuffix.toLowerCase()}_${Date.now().toString().slice(-6)}`;
  }

  // Attach the gateway order. If this cannot be recorded, the gateway id is withheld from the browser,
  // so the unrecorded gateway order can never be paid.
  if (ownerUatRedemption) {
    try {
      const attached = await repo.attachGatewayOrderAtomic!(order.id, razorpayOrderId);
      if (!attached.success) {
        // Another request attached its gateway order first. Ours is never shown, so it cannot be paid.
        const outcome = attached.order ? ownerReplay(attached.order, keyId) : null;
        return outcome || checkoutUnavailable();
      }
      Object.assign(order, attached.order || { razorpayOrderId, status: 'pending_payment' });
    } catch (err: any) {
      logCheckoutFailure(`owner-attach razorpayOrderId=${razorpayOrderId}`, orderNumber, err);
      return checkoutUnavailable();
    }
  } else {
    order.razorpayOrderId = razorpayOrderId;
    order.status = 'pending_payment';
    try {
      const persistHeader = typeof (repo as any).attachOrderHeader === 'function'
        ? () => (repo as any).attachOrderHeader(order)
        : () => repo.save(order);
      await persistHeader().catch(() => persistHeader());
    } catch (err: any) {
      logCheckoutFailure(`gateway-attach razorpayOrderId=${razorpayOrderId}`, orderNumber, err);
      return checkoutUnavailable();
    }
  }

  return {
    success: true,
    order,
    razorpayOrderId,
    razorpayKeyId: keyId || (isProductionEnvironment() ? '' : 'rzp_test_placeholder'),
    amountInSubunits,
    currency: 'INR',
    testMode: isTestMode
  };
}

/**
 * Authoritatively verifies Razorpay payment signature server-side, validates payment proof,
 * and executes multi-system fulfillment only upon verified payment.
 * Uses atomic CAS locking to prevent duplicate fulfillment from concurrent redirect/webhooks.
 */
export async function handleVerifyPayment(
  req: VerifyPaymentRequest,
  config?: OrderApiConfig
): Promise<{
  success: boolean;
  order?: StorefrontOrder;
  paymentVerified?: boolean;
  fulfillmentStatus?: string;
  isDuplicate?: boolean;
  error?: string;
}> {
  const baseConfig: OrderApiConfig = { ...config };
  for (const k of Object.keys(baseConfig) as (keyof OrderApiConfig)[]) {
    if (baseConfig[k] === undefined) {
      delete baseConfig[k];
    }
  }

  const effectiveConfig: OrderApiConfig = {
    ...baseConfig,
    ...(!isProductionEnvironment() ? activeVerifyConfigOverride : {})
  };

  // Fail closed if testing mock signature requested in production
  if (isProductionEnvironment() && effectiveConfig.allowTestMockSignature) {
    throw new Error('Test mock signature verification is strictly forbidden in production.');
  }

  // Durable order lookup
  const repo = getActiveOrderRepository();
  const order = await repo.get(req.orderId);
  if (!order) {
    return { success: false, error: `Order not found: ${req.orderId}` };
  }

  // Idempotency & Replay Protection: If order already fulfilled, return existing order
  if (order.status === 'fulfilled') {
    if (order.razorpayPaymentId && order.razorpayPaymentId === req.razorpayPaymentId) {
      return {
        success: true,
        order,
        paymentVerified: true,
        fulfillmentStatus: 'fulfilled',
        isDuplicate: true
      };
    }
    return {
      success: false,
      error: 'Order has already been fulfilled with a different payment ID. If you were charged twice, the extra payment is refunded by our team; no action is needed.'
    };
  }

  // If order was already marked paid or provisioning, handle replay gracefully
  if (order.status === 'paid' || order.status === 'provisioning') {
    if (order.razorpayPaymentId === req.razorpayPaymentId) {
      return {
        success: true,
        order,
        paymentVerified: true,
        fulfillmentStatus: order.status,
        isDuplicate: true
      };
    }
  }

  // Reject orders that are not in an allowable payment verification state
  if (order.status !== 'pending_payment') {
    return {
      success: false,
      error: `Order cannot be verified in current status '${order.status}'`
    };
  }

  // Commercial Safety Gate: Check if order was created as a paused bundle
  const isPausedOrder = Boolean((order.metadata as any)?.isPaused);
  const isAuthorizedTestBundle = Boolean(effectiveConfig.allowPausedBundleForTesting || (order.metadata as any)?.allowPausedBundleForTesting);

  if (isPausedOrder && !isAuthorizedTestBundle) {
    return {
      success: false,
      error: 'Payment verification forbidden: This bundle checkout is currently paused.'
    };
  }

  // Strict Order ID match: verify that the payment corresponds to this specific internal order
  if (req.razorpayOrderId !== order.razorpayOrderId) {
    return {
      success: false,
      error: `Razorpay order ID mismatch: expected ${order.razorpayOrderId}, received ${req.razorpayOrderId}`
    };
  }

  // Invariant: Synthetic test order references cannot be verified in production
  if (isProductionEnvironment() && order.razorpayOrderId?.startsWith('order_test_')) {
    return {
      success: false,
      error: 'Synthetic test order references cannot be verified in production mode. Genuine payment gateway order required.'
    };
  }

  const secret = effectiveConfig.razorpayKeySecret || process.env.RAZORPAY_KEY_SECRET;
  const keyId = effectiveConfig.razorpayKeyId || process.env.RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID;

  // Strict cryptographic HMAC signature verification
  if (secret) {
    const isValid = verifyRazorpayPaymentSignature({
      orderId: req.razorpayOrderId,
      paymentId: req.razorpayPaymentId,
      signature: req.razorpaySignature,
      secret
    });

    if (!isValid) {
      return { success: false, error: 'Invalid Razorpay payment signature. Verification failed.' };
    }
  } else if (effectiveConfig.allowTestMockSignature) {
    // Controlled test mode when explicitly passed by test suite
    if (req.razorpaySignature !== 'test_valid_mock_signature') {
      return { success: false, error: 'Invalid mock test signature.' };
    }
  } else {
    // Secret missing and test mode not explicitly granted
    return { success: false, error: 'Razorpay secret key not configured for payment verification.' };
  }

  // Production must never fulfill orders using signature-only verification.
  if (
    isProductionEnvironment() &&
    (
      !keyId ||
      !secret ||
      effectiveConfig.skipGatewayFetch ||
      keyId.startsWith('rzp_test_placeholder')
    )
  ) {
    return {
      success: false,
      error: 'Production payment verification is not fully configured.'
    };
  }

  if (
    keyId &&
    ((isLivePaymentEnvironment() && !keyId.startsWith('rzp_live_')) ||
      (!isLivePaymentEnvironment() && !keyId.startsWith('rzp_test_')))
  ) {
    return {
      success: false,
      error: isLivePaymentEnvironment()
        ? 'Production payment verification requires a Razorpay live key (rzp_live_).'
        : 'Non-production payment verification requires a Razorpay test key (rzp_test_).'
    };
  }

  // Gateway verification may be bypassed only through the explicit non-production test option.
  if (
    !effectiveConfig.skipGatewayFetch &&
    (!keyId || !secret || keyId.startsWith('rzp_test_placeholder'))
  ) {
    return {
      success: false,
      error: 'Razorpay gateway verification is not fully configured.'
    };
  }

  // Razorpay fee/GST captured for profitability reporting (paise; null when unavailable)
  let gatewayFinancials: Record<string, unknown> | undefined;

  // Gateway payment verification and capture enforcement.
  // An explicit skip is reserved for non-production tests; production is rejected above.
  if (!effectiveConfig.skipGatewayFetch) {
    try {
      let payment = await fetchRazorpayPayment({
        paymentId: req.razorpayPaymentId,
        keyId,
        keySecret: secret,
        fetchFn: effectiveConfig.fetchFn
      });

      if (payment.order_id !== order.razorpayOrderId) {
        return { success: false, error: 'Payment entity order_id does not match storefront order.' };
      }

      const expectedSubunits = toPaise(order.amountInr);
      if (payment.amount !== expectedSubunits) {
        return {
          success: false,
          error: `Payment amount mismatch: expected ₹${order.amountInr} (${expectedSubunits} subunits), got ${payment.amount}`
        };
      }

      if (payment.currency !== order.currency) {
        return {
          success: false,
          error: `Payment currency mismatch: expected ${order.currency}, got ${payment.currency}`
        };
      }

      // If payment is authorized but not yet captured, execute server-side capture
      if (payment.status === 'authorized') {
        try {
          payment = await captureRazorpayPayment({
            paymentId: req.razorpayPaymentId,
            amountInSubunits: expectedSubunits,
            currency: order.currency,
            keyId,
            keySecret: secret,
            fetchFn: effectiveConfig.fetchFn
          });
        } catch (capErr: any) {
          // Re-fetch to confirm whether capture succeeded despite network timeout/drop
          try {
            const refetched = await fetchRazorpayPayment({
              paymentId: req.razorpayPaymentId,
              keyId,
              keySecret: secret,
              fetchFn: effectiveConfig.fetchFn
            });
            if (refetched.status === 'captured') {
              payment = refetched;
            } else {
              return {
                success: false,
                error: `Payment is authorized but capture could not be completed: ${capErr.message}`
              };
            }
          } catch {
            return {
              success: false,
              error: `Payment capture failed: ${capErr.message}`
            };
          }
        }
      }

      // Validate the final gateway response after fetch/capture/refetch.
      if (
        payment.id !== req.razorpayPaymentId ||
        payment.order_id !== order.razorpayOrderId ||
        payment.amount !== expectedSubunits ||
        payment.currency !== order.currency
      ) {
        return {
          success: false,
          error: 'Final Razorpay payment details failed strict verification.'
        };
      }

      // STRICT INVARIANT: Digital fulfillment requires payment in 'captured' status!
      if (payment.status !== 'captured') {
        return {
          success: false,
          error: `Payment cannot trigger fulfillment because it is not captured (current status: ${payment.status})`
        };
      }
      gatewayFinancials = extractGatewayFinancials(payment);
    } catch (err: any) {
      // Fail closed in every environment when gateway verification was attempted.
      return {
        success: false,
        error: `Failed to confirm payment status with Razorpay: ${err.message}`
      };
    }
  }

  // Atomic Compare-And-Swap transition from 'pending_payment' to 'paid'
  const atomicTransition = await repo.transitionStatusAtomic(
    order.id,
    'pending_payment',
    'paid',
    {
      razorpayPaymentId: req.razorpayPaymentId,
      razorpaySignature: req.razorpaySignature
    }
  );

  if (!atomicTransition.success || !atomicTransition.order) {
    // If CAS failed because order was already updated to paid/provisioning/fulfilled by a simultaneous webhook,
    // verify payment ownership and return truthful success indicating verified payment and in-flight/completed fulfillment
    const current = await repo.get(order.id);
    if (current && (current.status === 'paid' || current.status === 'fulfilled' || current.status === 'provisioning')) {
      if (current.razorpayPaymentId && current.razorpayPaymentId !== req.razorpayPaymentId) {
        return {
          success: false,
          error: 'Order was already marked paid with a different payment ID. If you were charged twice, the extra payment is refunded by our team; no action is needed.'
        };
      }
      return {
        success: true,
        order: current,
        paymentVerified: true,
        fulfillmentStatus: current.status,
        isDuplicate: true
      };
    }
    return { success: false, error: atomicTransition.error || 'Failed to update order status atomically.' };
  }

  const paidOrder = atomicTransition.order;
  if (gatewayFinancials) paidOrder.metadata = { ...(paidOrder.metadata || {}), gateway: gatewayFinancials };
  // The browser reports the visitor's consent at payment completion; it overrides the checkout-time
  // value (covers consent granted or withdrawn during checkout). Server conversions need 'granted'.
  const consentAtVerification = normalizeConsent(req.consent);
  if (consentAtVerification) {
    const md: Record<string, any> = { ...(paidOrder.metadata || {}) };
    md.attribution = { ...(md.attribution || {}), consent: consentAtVerification };
    if (consentAtVerification !== 'granted') delete md.attribution.client_user_agent;
    md.consentAtVerification = consentAtVerification;
    paidOrder.metadata = md;
  }

  // Server-side ad conversion (bounded, never throws). Only the CAS winner reaches here.
  await reportVerifiedPurchase(paidOrder);

  // Trigger provisioning orchestrator
  const orchestration = await executeOrderProvisioning(paidOrder, resolveProvisioningOptions(effectiveConfig));
  orchestration.order = await notifyOrderOutcome(orchestration.order);
  await repo.save(orchestration.order);

  // Crucial Rule: An order is ONLY fulfilled if all entitlements actually succeeded
  if (orchestration.allSucceeded) {
    return {
      success: true,
      order: orchestration.order,
      paymentVerified: true,
      fulfillmentStatus: 'fulfilled'
    };
  }

  return {
    success: false,
    order: orchestration.order,
    paymentVerified: true,
    fulfillmentStatus: orchestration.order.status,
    error: 'Payment was successfully verified, but one or more product entitlements failed to provision.'
  };
}

/**
 * Handles incoming Razorpay Webhook events (e.g. payment.captured).
 * Provides asynchronous verification and idempotent fulfillment.
 */
/** 'foreign' = another app on the shared gateway account; 'unknown' = could not tell, so retry. */
async function isUnrecordedStorefrontPayment(
  rzpOrderId: string | undefined,
  config?: { razorpayKeyId?: string; razorpayKeySecret?: string; fetchFn?: typeof fetch }
): Promise<'storefront' | 'foreign' | 'unknown'> {
  const keyId = config?.razorpayKeyId || process.env.RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID;
  const keySecret = config?.razorpayKeySecret || process.env.RAZORPAY_KEY_SECRET;
  if (!rzpOrderId || !keyId || !keySecret) return 'unknown';
  try {
    const gatewayOrder = await fetchRazorpayOrder({ orderId: rzpOrderId, keyId, keySecret, fetchFn: config?.fetchFn });
    return gatewayOrder.receipt?.startsWith('PRGN-') || gatewayOrder.notes?.storefront_order_id ? 'storefront' : 'foreign';
  } catch {
    return 'unknown';
  }
}

export async function handleRazorpayWebhook(
  rawBody: string | Buffer,
  signature: string,
  config?: { webhookSecret?: string; provisioningOptions?: ProvisioningOptions; razorpayKeyId?: string; razorpayKeySecret?: string; fetchFn?: typeof fetch }
): Promise<{
  success: boolean;
  event?: string;
  orderId?: string;
  isDuplicate?: boolean;
  duplicatePayment?: boolean;
  ignored?: boolean;
  error?: string;
}> {
  const webhookSecret = config?.webhookSecret || process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!webhookSecret) {
    return { success: false, error: 'RAZORPAY_WEBHOOK_SECRET is not configured.' };
  }

  const isValid = verifyRazorpayWebhookSignature({
    rawBody,
    signature,
    webhookSecret
  });

  if (!isValid) {
    return { success: false, error: 'Invalid webhook signature.' };
  }

  let eventData: any;
  try {
    eventData = JSON.parse(typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8'));
  } catch {
    return { success: false, error: 'Malformed webhook JSON payload.' };
  }

  if (eventData.event === 'payment.captured') {
    const payment = eventData.payload?.payment?.entity;
    if (!payment) {
      return { success: false, error: 'Missing payment entity in webhook payload.' };
    }

    const rzpOrderId = payment.order_id;
    // Find matching order in durable repository by razorpayOrderId
    const repo = getActiveOrderRepository();
    const matchedOrder = rzpOrderId ? await repo.findByRazorpayOrderId(rzpOrderId) : null;

    if (!matchedOrder) {
      // Money captured for a storefront order we have no record of must not be acknowledged silently.
      const unmatched = await isUnrecordedStorefrontPayment(rzpOrderId, config);
      if (unmatched !== 'foreign') {
        console.error(`[webhook] UNMATCHED storefront payment ${payment.id} gateway order ${rzpOrderId} (${unmatched})`);
        if (unmatched === 'storefront') {
          await alertSupport('Captured payment without a storefront order', [
            `Payment ${payment.id}, gateway order ${rzpOrderId}, amount ${Number(payment.amount || 0) / 100} ${payment.currency}.`,
            'Check Razorpay, then fulfil manually or refund. Razorpay will redeliver this event.'
          ]);
        }
        return { success: false, event: eventData.event, error: 'Payment could not be matched to a storefront order.' };
      }
      // The Razorpay account may also serve the LMS/Reader directly. A signed event for an order this
      // storefront never created is acknowledged (2xx) so Razorpay does not retry it or disable the webhook.
      console.warn('[webhook] ignoring payment.captured for a non-storefront Razorpay order');
      return { success: true, event: eventData.event, ignored: true, error: `No internal order found for Razorpay order ID ${rzpOrderId}` };
    }

    // Safety Gate: Reject webhook provisioning if order was marked paused
    const isPausedOrder = Boolean((matchedOrder.metadata as any)?.isPaused);
    const isAuthorizedTestBundle = Boolean((matchedOrder.metadata as any)?.allowPausedBundleForTesting);

    if (isPausedOrder && !isAuthorizedTestBundle) {
      return {
        success: false,
        error: 'Webhook fulfillment rejected: This bundle checkout is currently paused.'
      };
    }

    // Validate critical fields before fulfillment or duplicate acknowledgement.
    if (
      !payment.id ||
      !payment.order_id ||
      payment.order_id !== matchedOrder.razorpayOrderId ||
      payment.currency !== matchedOrder.currency ||
      payment.status !== 'captured'
    ) {
      return {
        success: false,
        error: 'Webhook payment details failed strict verification.'
      };
    }

    // Validate amount.
    const expectedSubunits = toPaise(matchedOrder.amountInr);
    if (payment.amount !== expectedSubunits) {
      return {
        success: false,
        error: `Webhook amount mismatch: expected ${expectedSubunits}, received ${payment.amount}`
      };
    }

    // A second captured payment on an already-paid order (customer paid twice): never re-fulfil;
    // record it for refund, alert support, and acknowledge so Razorpay stops retrying.
    if (matchedOrder.razorpayPaymentId && matchedOrder.razorpayPaymentId !== payment.id) {
      await recordAndAlertDuplicatePayment(repo, matchedOrder, payment, 'webhook');
      return {
        success: true,
        event: eventData.event,
        orderId: matchedOrder.id,
        isDuplicate: true,
        duplicatePayment: true,
        error: 'Duplicate webhook payment ID does not match the stored order payment; recorded for refund.'
      };
    }

    // A duplicate is valid only when it matches the stored payment ID.
    if (
      matchedOrder.status === 'fulfilled' ||
      matchedOrder.status === 'paid' ||
      matchedOrder.status === 'provisioning'
    ) {
      if (!matchedOrder.razorpayPaymentId) {
        return {
          success: false,
          error: 'Duplicate webhook payment ID does not match the stored order payment.'
        };
      }

      return {
        success: true,
        event: eventData.event,
        orderId: matchedOrder.id,
        isDuplicate: true
      };
    }

    // Atomic CAS transition
    const atomicTransition = await repo.transitionStatusAtomic(
      matchedOrder.id,
      'pending_payment',
      'paid',
      { razorpayPaymentId: payment.id }
    );

    if (!atomicTransition.success || !atomicTransition.order) {
      // Lost the race to the browser verification or a reconciliation. If that winner recorded a
      // different payment, this one is a duplicate charge.
      const current = await repo.get(matchedOrder.id);
      if (current?.razorpayPaymentId && current.razorpayPaymentId !== payment.id) {
        await recordAndAlertDuplicatePayment(repo, current, payment, 'webhook');
        return { success: true, event: eventData.event, orderId: matchedOrder.id, isDuplicate: true, duplicatePayment: true };
      }
      if (current?.razorpayPaymentId === payment.id && current.status !== 'pending_payment') {
        return { success: true, event: eventData.event, orderId: matchedOrder.id, isDuplicate: true };
      }
      return { success: false, event: eventData.event, error: 'Captured payment has not been recorded; redeliver this event.' };
    }

    const paidOrder = atomicTransition.order;
    paidOrder.metadata = { ...(paidOrder.metadata || {}), gateway: extractGatewayFinancials(payment) };
    await reportVerifiedPurchase(paidOrder);
    const orchestration = await executeOrderProvisioning(paidOrder, resolveProvisioningOptions(config));
    orchestration.order = await notifyOrderOutcome(orchestration.order);
    await repo.save(orchestration.order);

    return {
      success: orchestration.allSucceeded,
      event: eventData.event,
      orderId: orchestration.order.id,
      isDuplicate: false
    };
  }

  if (eventData.event === 'refund.processed') {
    const refund = eventData.payload?.refund?.entity;
    const refundedPayment = eventData.payload?.payment?.entity;
    if (!refund?.id || !refund?.payment_id) {
      return { success: false, error: 'Missing refund entity in webhook payload.' };
    }
    const repo = getActiveOrderRepository();
    let order: StorefrontOrder | null = null;
    if (refundedPayment?.order_id) order = await repo.findByRazorpayOrderId(refundedPayment.order_id);
    if (!order && typeof (repo as any).findByRazorpayPaymentId === 'function') {
      order = await (repo as any).findByRazorpayPaymentId(refund.payment_id);
    }
    if (!order) {
      let gatewayOrderId = refundedPayment?.order_id;
      const keyId = config?.razorpayKeyId || process.env.RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID;
      const keySecret = config?.razorpayKeySecret || process.env.RAZORPAY_KEY_SECRET;
      if (!gatewayOrderId && keyId && keySecret) {
        try {
          const payment = await fetchRazorpayPayment({ paymentId: refund.payment_id, keyId, keySecret, fetchFn: config?.fetchFn });
          gatewayOrderId = payment.order_id;
        } catch {
          return { success: false, event: eventData.event, error: 'Refund payment lookup failed; retry.' };
        }
      }
      const ownership = await isUnrecordedStorefrontPayment(gatewayOrderId, config);
      if (ownership === 'foreign') return { success: true, event: eventData.event, ignored: true };
      return { success: false, event: eventData.event, error: 'Refund does not yet match a recorded payment.' };
    }
    if ((refundedPayment?.id && refundedPayment.id !== refund.payment_id)
        || !Number.isSafeInteger(refund.amount) || refund.amount <= 0
        || (refund.currency && refund.currency !== order.currency)
        || (refund.status && refund.status !== 'processed')) {
      return { success: false, error: 'Invalid refund details.' };
    }
    if (refund.payment_id !== order.razorpayPaymentId &&
        !order.metadata?.duplicatePayments?.some((payment: { paymentId: string }) => payment.paymentId === refund.payment_id)) {
      return { success: false, event: eventData.event, orderId: order.id, error: 'Awaiting matching captured payment; retry refund.' };
    }
    const applied = applyRefund(order, { id: refund.id, payment_id: refund.payment_id, amount: refund.amount, status: refund.status });
    if (applied.isNew) {
      await repo.save(applied.order);
      await reportRefund(applied.order, { id: refund.id, paymentId: refund.payment_id, amountPaise: refund.amount, at: refund.created_at }, { fetchFn: config?.fetchFn, timeoutMs: 1500 });
      await alertSupport(`Refund recorded: ${order.orderNumber}`, [
        `Order: ${order.orderNumber} (${order.sku})`,
        `Refund ${refund.id} for payment ${refund.payment_id}: ${Number(refund.amount || 0) / 100} ${refund.currency || order.currency}`,
        `Applied to: ${applied.target}${applied.fullyRefunded ? ' (fully refunded: access is being removed)' : ' (access unchanged: decide per the support SOP)'}`
      ]);
    }
    // A full refund of the purchase removes access. Redeliveries retry whatever failed earlier.
    const current = applied.isNew ? applied.order : order;
    if (current.status === 'refunded') {
      const revocation = await revokeRefundedOrder(current, config?.provisioningOptions || resolveProvisioningOptions(), config?.fetchFn || fetch);
      if (revocation.changed) await repo.save(revocation.order);
      if (revocation.failures.length) {
        await alertSupport(`Access NOT removed after refund: ${order.orderNumber}`, revocation.failures);
        console.error(`[webhook] revocation incomplete order=${order.orderNumber} ${revocation.failures.join('; ')}`);
        return { success: false, event: eventData.event, orderId: order.id, error: 'Access revocation incomplete; redeliver this event.' };
      }
    }
    return { success: true, event: eventData.event, orderId: order.id, isDuplicate: !applied.isNew };
  }

  return { success: true, event: eventData.event };
}

async function alertSupport(subject: string, lines: string[]): Promise<void> {
  const to = process.env.SUPPORT_ALERT_EMAIL || process.env.SUPPORT_EMAIL || 'hello@peregrinehub.com';
  const text = [...lines, '', 'Automated storefront alert. No card details are included.'].join('\n');
  const escapeHtml = (v: string) => v.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
  const html = `<div style="font-family:system-ui,sans-serif;line-height:1.5">${lines.map((l) => `<p>${escapeHtml(l)}</p>`).join('')}</div>`;
  try {
    await sendEmail(to, { subject: `[Peregrine storefront] ${subject}`, text, html });
  } catch {
    // Alerts never affect payment handling.
  }
}

async function recordAndAlertDuplicatePayment(
  repo: IOrderRepository,
  order: StorefrontOrder,
  payment: { id: string; amount: number; currency: string },
  source: 'webhook' | 'verify' | 'reconcile'
): Promise<void> {
  const recorded = recordDuplicatePayment(order, payment, source);
  if (!recorded.isNew) return;
  await repo.save(recorded.order);
  console.warn(`[payments] duplicate captured payment recorded for ${order.orderNumber}; refund required`);
  await alertSupport(`Duplicate payment, refund required: ${order.orderNumber}`, [
    `Order ${order.orderNumber} (${order.sku}) is already paid with ${order.razorpayPaymentId}.`,
    `A second captured payment ${payment.id} of ${Number(payment.amount || 0) / 100} ${payment.currency} was received (${source}).`,
    'Refund the second payment in Razorpay > Payments. The refund is recorded automatically when Razorpay sends refund.processed.'
  ]);
}

/**
 * Retries provisioning for an unfulfilled or partially provisioned order.
 */
export async function handleRetryProvisioning(
  orderId: string,
  options?: ProvisioningOptions
): Promise<{
  success: boolean;
  order?: StorefrontOrder;
  error?: string;
}> {
  const repo = getActiveOrderRepository();
  const order = await repo.get(orderId);
  if (!order) {
    return { success: false, error: `Order not found: ${orderId}` };
  }

  try {
    const orchestration = await retryOrderProvisioning(order, options || resolveProvisioningOptions());
    orchestration.order = await notifyOrderOutcome(orchestration.order);
    await repo.save(orchestration.order);
    return {
      success: orchestration.allSucceeded,
      order: orchestration.order
    };
  } catch (err: any) {
    return {
      success: false,
      error: err.message || String(err)
    };
  }
}

/**
 * Reconciles an ambiguous order directly against Razorpay gateway status before allowing retries or refunds.
 * Prevents double-charging customers when client responses were lost or ambiguous.
 */
export async function reconcileOrderPayment(
  orderId: string,
  config?: OrderApiConfig
): Promise<{
  reconciled: boolean;
  order: StorefrontOrder | null;
  status: string;
  paymentId?: string;
  error?: string;
}> {
  const repo = getActiveOrderRepository();
  const order = await repo.get(orderId);
  if (!order) {
    return { reconciled: false, order: null, status: 'not_found', error: `Order not found: ${orderId}` };
  }

  // Safety Gate: Reject reconciliation for paused bundle orders
  const isPausedOrder = Boolean((order.metadata as any)?.isPaused);
  const isAuthorizedTestBundle = Boolean(config?.allowPausedBundleForTesting || (order.metadata as any)?.allowPausedBundleForTesting);

  if (isPausedOrder && !isAuthorizedTestBundle) {
    return {
      reconciled: false,
      order,
      status: order.status,
      error: 'Reconciliation forbidden: This bundle checkout is currently paused.'
    };
  }

  const keyId = config?.razorpayKeyId || process.env.RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID;
  const secret = config?.razorpayKeySecret || process.env.RAZORPAY_KEY_SECRET;

  if (order.status === 'fulfilled') {
    return { reconciled: true, order, status: 'fulfilled', paymentId: order.razorpayPaymentId };
  }

  if (!order.razorpayOrderId || !keyId || !secret) {
    return { reconciled: true, order, status: order.status, paymentId: order.razorpayPaymentId };
  }

  try {
    if (
      !order.razorpayPaymentId &&
      order.status === 'pending_payment' &&
      !/^order_(test|free)_/.test(order.razorpayOrderId)
    ) {
      const expected = toPaise(order.amountInr);
      const payments = await fetchRazorpayOrderPayments({
        razorpayOrderId: order.razorpayOrderId,
        keyId,
        keySecret: secret,
        fetchFn: config?.fetchFn
      });
      const eligible = payments.filter(
        (p) => p.order_id === order.razorpayOrderId && p.amount === expected && p.currency === order.currency
      );
      let chosen = eligible.find((p) => p.status === 'captured') || eligible.find((p) => p.status === 'authorized');
      if (chosen && chosen.status === 'authorized') {
        try {
          chosen = await captureRazorpayPayment({
            paymentId: chosen.id,
            amountInSubunits: expected,
            currency: order.currency,
            keyId,
            keySecret: secret,
            fetchFn: config?.fetchFn
          });
        } catch {
          chosen = undefined;
        }
      }
      if (!chosen || chosen.status !== 'captured') {
        return { reconciled: true, order, status: order.status };
      }
      const transitioned = await repo.transitionStatusAtomic(order.id, 'pending_payment', 'paid', { razorpayPaymentId: chosen.id });
      let latest: StorefrontOrder | null = transitioned.order || (await repo.get(order.id));
      if (transitioned.success && transitioned.order) {
        transitioned.order.metadata = { ...(transitioned.order.metadata || {}), gateway: extractGatewayFinancials(chosen), reconciledFromGateway: true };
        await reportVerifiedPurchase(transitioned.order);
        const orchestration = await executeOrderProvisioning(transitioned.order, resolveProvisioningOptions(config));
        orchestration.order = await notifyOrderOutcome(orchestration.order);
        await repo.save(orchestration.order);
        latest = orchestration.order;
      }
      // Any other captured payment on the same Razorpay order is a duplicate charge.
      for (const extra of eligible.filter((p) => p.status === 'captured' && p.id !== latest?.razorpayPaymentId)) {
        const fresh = (await repo.get(order.id)) || latest;
        if (fresh) await recordAndAlertDuplicatePayment(repo, fresh, extra, 'reconcile');
      }
      return { reconciled: true, order: latest, status: latest?.status || order.status, paymentId: latest?.razorpayPaymentId };
    }

    if (order.razorpayPaymentId) {
      let payment = await fetchRazorpayPayment({
        paymentId: order.razorpayPaymentId,
        keyId,
        keySecret: secret,
        fetchFn: config?.fetchFn
      });

      // If authorized, attempt capture
      if (payment.status === 'authorized') {
        try {
          payment = await captureRazorpayPayment({
            paymentId: order.razorpayPaymentId,
            amountInSubunits: toPaise(order.amountInr),
            currency: order.currency,
            keyId,
            keySecret: secret,
            fetchFn: config?.fetchFn
          });
        } catch {
          // Keep current status if capture fails
        }
      }

      if (payment.status === 'captured') {
        if (order.status === 'pending_payment') {
          const transitioned = await repo.transitionStatusAtomic(
            order.id,
            'pending_payment',
            'paid',
            { razorpayPaymentId: payment.id }
          );
          if (transitioned.success && transitioned.order) {
            transitioned.order.metadata = { ...(transitioned.order.metadata || {}), gateway: extractGatewayFinancials(payment) };
            await reportVerifiedPurchase(transitioned.order);
            const orchestration = await executeOrderProvisioning(
              transitioned.order,
              resolveProvisioningOptions(config)
            );
            orchestration.order = await notifyOrderOutcome(orchestration.order);
            await repo.save(orchestration.order);
            return {
              reconciled: true,
              order: orchestration.order,
              status: orchestration.order.status,
              paymentId: payment.id
            };
          }
        }
      }
    }
    return { reconciled: true, order, status: order.status, paymentId: order.razorpayPaymentId };
  } catch (err: any) {
    return { reconciled: false, order, status: order.status, error: err.message };
  }
}


/**
 * Access recovery: re-sends access emails for paid orders belonging to an email address.
 * Always returns the same generic response (no account/order enumeration). Sends only to the
 * address on file, at most once per order every 10 minutes.
 */
export const RECOVERY_UNAVAILABLE_MESSAGE =
  'We cannot send email right now, so no access links have been sent. Please write to hello@peregrinehub.com with your order or payment ID.';

export async function handleResendAccess(
  req: { email?: string },
  options?: { fetchFn?: typeof fetch; now?: Date }
): Promise<{ success: boolean; message: string; code?: 'RECOVERY_UNAVAILABLE' }> {
  // Fail closed before any lookup, so the answer is the same for every address and never claims a send.
  if (!isEmailConfigured()) return { success: false, code: 'RECOVERY_UNAVAILABLE', message: RECOVERY_UNAVAILABLE_MESSAGE };
  const generic = { success: true as const, message: 'If we find paid orders for this email address, we will email the access links to it. If nothing arrives within 15 minutes, write to hello@peregrinehub.com.' };
  const email = typeof req?.email === 'string' ? req.email.trim().toLowerCase() : '';
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return generic;

  const repo = getActiveOrderRepository();
  if (typeof (repo as any).findPaidOrdersByEmail !== 'function') return generic;
  const allOrders: StorefrontOrder[] = await (repo as any).findPaidOrdersByEmail(email);
  // Refunded orders never receive access links again.
  const orders = allOrders.filter((o) => o.status !== 'refunded' && o.status !== 'refund_pending');
  const now = options?.now || new Date();
  // Abuse limits per email address (across all its orders): at most one recovery send every
  // 10 minutes and at most RECOVERY_DAILY_LIMIT per 24 hours. Responses stay generic.
  const sends = new Set<string>();
  for (const o of allOrders) {
    for (const t of ((o.metadata as any)?.recoveryEmailLog || []) as string[]) sends.add(t);
  }
  const sendTimes = [...sends].map((t) => new Date(t).getTime()).filter((t) => Number.isFinite(t));
  const lastSend = sendTimes.length ? Math.max(...sendTimes) : 0;
  if (lastSend && now.getTime() - lastSend < RECOVERY_MIN_INTERVAL_MS) return generic;
  if (sendTimes.filter((t) => now.getTime() - t < 24 * 60 * 60 * 1000).length >= RECOVERY_DAILY_LIMIT) return generic;
  for (const order of orders.slice(0, 3)) {
    const last = (order.metadata as any)?.lastAccessEmailAt;
    if (last && now.getTime() - new Date(last).getTime() < RECOVERY_MIN_INTERVAL_MS) continue;
    const result = await sendEmail(order.customerEmail, buildOrderEmail(order, 'recovery'), { fetchFn: options?.fetchFn });
    const log = [...(((order.metadata as any)?.recoveryEmailLog || []) as string[]), now.toISOString()].slice(-10);
    await repo.save({ ...order, metadata: { ...(order.metadata || {}), lastAccessEmailAt: now.toISOString(), lastAccessEmailResult: result.sent ? 'sent' : result.reason, recoveryEmailLog: log } });
  }
  return generic;
}


/**
 * Support/admin: retry fulfilment (and reconcile with Razorpay first) for one order.
 * Protected by ADMIN_API_TOKEN (>=32 chars, bearer, timing-safe). Never charges the customer:
 * it only re-runs entitlement grants for an order that already has verified payment evidence.
 */
function isAdminAuthorized(authHeader: string | null | undefined): boolean {
  const expected = process.env.ADMIN_API_TOKEN || '';
  const token = typeof authHeader === 'string' && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  return expected.length >= 32 && token.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected));
}

/**
 * Reconciliation sweep: pending_payment orders older than olderThanMinutes (default 15) and newer
 * than maxAgeHours (default 72) are checked against Razorpay; captured payments are fulfilled
 * exactly once (atomic transition), duplicates are recorded for refund. Never creates charges.
 */
export async function handleReconcilePendingOrders(options?: {
  now?: Date;
  olderThanMinutes?: number;
  maxAgeHours?: number;
  limit?: number;
  config?: OrderApiConfig;
}): Promise<{ checked: number; progressed: number; stillPending: number; errors: number }> {
  const repo = getActiveOrderRepository();
  const summary = { checked: 0, progressed: 0, stillPending: 0, errors: 0 };
  if (typeof (repo as any).findPendingPaymentOrders !== 'function') return summary;
  const now = options?.now || new Date();
  const before = new Date(now.getTime() - (options?.olderThanMinutes ?? 15) * 60 * 1000);
  const after = new Date(now.getTime() - (options?.maxAgeHours ?? 72) * 60 * 60 * 1000);
  const pending: StorefrontOrder[] = await (repo as any).findPendingPaymentOrders(before, after, options?.limit ?? 25);
  for (const order of pending) {
    summary.checked++;
    try {
      const r = await reconcileOrderPayment(order.id, options?.config);
      if (!r.reconciled) summary.errors++;
      else if (r.status !== 'pending_payment') summary.progressed++;
      else summary.stillPending++;
    } catch {
      summary.errors++;
    }
  }
  return summary;
}

/** Support/admin: run the reconciliation sweep now. Protected by ADMIN_API_TOKEN. */
export async function handleAdminReconcilePending(
  authHeader: string | null | undefined
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!isAdminAuthorized(authHeader)) return { status: 401, body: { success: false, error: 'Unauthorized' } };
  const summary = await handleReconcilePendingOrders();
  return { status: 200, body: { success: true, ...summary } };
}

export async function handleAdminRetry(
  authHeader: string | null | undefined,
  body: { orderNumber?: string }
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!isAdminAuthorized(authHeader)) return { status: 401, body: { success: false, error: 'Unauthorized' } };

  const orderNumber = typeof body?.orderNumber === 'string' ? body.orderNumber.trim() : '';
  if (!/^PRGN-\d{8}-[A-F0-9]{6}$/.test(orderNumber)) return { status: 400, body: { success: false, error: 'Invalid orderNumber' } };

  const repo = getActiveOrderRepository();
  const order = await repo.findByOrderNumber(orderNumber);
  if (!order) return { status: 404, body: { success: false, error: 'Order not found' } };

  if (order.status === 'pending_payment') {
    const r = await reconcileOrderPayment(order.id);
    return { status: 200, body: { success: r.reconciled, action: 'reconciled', status: r.status, error: r.error } };
  }
  if (!isInterruptedPaidOrder(order) && order.status !== 'failed' && order.status !== 'partially_provisioned') {
    return { status: 409, body: { success: false, error: `Order is '${order.status}'; nothing to retry.` } };
  }
  if (!order.razorpayPaymentId && !order.paymentVerifiedAt) {
    return { status: 409, body: { success: false, error: 'No verified payment on this order; it cannot be fulfilled.' } };
  }
  const r = await handleRetryProvisioning(order.id);
  return {
    status: 200,
    body: {
      success: r.success,
      action: 'retried',
      status: r.order?.status,
      items: (r.order?.items || []).map(i => ({ sku: i.sku, status: i.provisioningStatus, lastError: i.lastError }))
    }
  };
}

const CHECKOUT_SKUS = ['SKU_BOOK_KHALIJI_STORIES', 'SKU_LMS_SPOKEN_ARABIC', 'SKU_BUNDLE_ALL_IN_ONE'];

/** Public storefront status for the page (no secrets, no environment details). The page allows payment only for availableSkus. */
export function storefrontStatus(unavailable: string[] = unavailableSkus()): { salesEnabled: boolean; message: string | null; availableSkus: string[]; unavailableSkus: string[]; unavailableMessage: string } {
  const enabled = salesEnabled();
  return { salesEnabled: enabled, message: enabled ? null : SALES_PAUSED_MESSAGE, availableSkus: CHECKOUT_SKUS.filter((s) => !unavailable.includes(s)), unavailableSkus: unavailable, unavailableMessage: PRODUCT_UNAVAILABLE_MESSAGE };
}

/** The same status with the live LMS check: Course and Package close by themselves while the LMS cannot enrol buyers. */
export async function liveStorefrontStatus() {
  const reasons = await liveUnavailability();
  return { ...storefrontStatus(Object.keys(reasons)), unavailableReasons: reasons };
}

const RETRY_WAIT_MS = 10 * 60 * 1000;
const RETRY_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Hourly delivery retry: orders with a verified payment whose access is incomplete are fulfilled again.
 * Grants already made are kept, both services treat a repeated order id as the same grant, no payment is
 * ever created, and refunded orders are left alone. The customer is emailed when delivery completes.
 */
export async function handleRetryUndelivered(options?: { now?: Date; limit?: number; config?: OrderApiConfig }): Promise<{ found: number; delivered: number; stillFailing: number }> {
  const repo = getActiveOrderRepository();
  const out = { found: 0, delivered: 0, stillFailing: 0 };
  if (typeof repo.findUndeliveredPaidOrders !== 'function') return out;
  const now = (options?.now ?? new Date()).getTime();
  const orders = await repo.findUndeliveredPaidOrders(new Date(now - RETRY_WAIT_MS), new Date(now - RETRY_MAX_AGE_MS), options?.limit ?? 5);
  for (const listed of orders) {
    const order = (await repo.get(listed.id)) || listed;
    const meta: any = order.metadata || {};
    if (!order.razorpayPaymentId || Number(meta.refundedPaise) > 0 || !['paid', 'failed', 'partially_provisioned'].includes(order.status)) continue;
    out.found++;
    try {
      const result = await executeOrderProvisioning(order, resolveProvisioningOptions(options?.config));
      result.order = await notifyOrderOutcome(result.order);
      await repo.save(result.order);
      if (result.allSucceeded) out.delivered++;
      else { out.stillFailing++; console.error(`[retry-delivery] order=${order.orderNumber} still incomplete`); }
    } catch (err: any) {
      out.stillFailing++;
      console.error(`[retry-delivery] order=${order.orderNumber} error=${err?.message || 'unknown'}`);
    }
  }
  return out;
}

const RECOVERY_MIN_INTERVAL_MS = 10 * 60 * 1000;
const RECOVERY_DAILY_LIMIT = 5;

function normalizeConsent(value: unknown): 'granted' | 'denied' | 'unset' | null {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  return v === 'granted' || v === 'denied' || v === 'unset' ? v : null;
}
