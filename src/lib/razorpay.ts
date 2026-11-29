import crypto from 'node:crypto';

export interface CreateRazorpayOrderParams {
  amountInSubunits: number; // e.g. 49900 for ₹499.00
  currency: string;
  receipt: string;
  notes?: Record<string, string>;
  keyId: string;
  keySecret: string;
  fetchFn?: typeof fetch;
}

export interface RazorpayOrderResponse {
  id: string;
  entity: string;
  amount: number;
  amount_paid: number;
  amount_due: number;
  currency: string;
  receipt: string;
  status: string;
  attempts: number;
  notes: Record<string, string>;
  created_at: number;
}

export interface RazorpayPaymentResponse {
  id: string;
  entity: string;
  amount: number;
  currency: string;
  status: string;
  order_id: string;
  invoice_id: string | null;
  international: boolean;
  method: string;
  amount_refunded: number;
  refund_status: string | null;
  captured: boolean;
  description: string;
  card_id: string | null;
  bank: string | null;
  wallet: string | null;
  vpa: string | null;
  email: string;
  contact: string;
  notes: Record<string, string>;
  fee: number;
  tax: number;
  error_code: string | null;
  error_description: string | null;
  created_at: number;
}

/**
 * Upper bound for one Orders API call. Owner draft recovery leases a draft for 2 minutes, so lookup +
 * create (2 x 20 s) always finish or fail inside the lease and a second recovery cannot overlap.
 */
export const RAZORPAY_ORDER_TIMEOUT_MS = 20_000;

/**
 * Lists gateway orders whose receipt equals `receipt` exactly (GET /v1/orders?receipt=...).
 * Used before re-creating an order for an interrupted owner draft, so a gateway order created by an
 * earlier attempt whose response was lost is reused instead of duplicated. Throws on any failure.
 */
export async function findRazorpayOrdersByReceipt(params: {
  receipt: string; keyId: string; keySecret: string; fetchFn?: typeof fetch;
}): Promise<RazorpayOrderResponse[]> {
  const { receipt, keyId, keySecret, fetchFn } = params;
  if (!receipt || !keyId || !keySecret) throw new Error('receipt and Razorpay credentials are required');
  const authHeader = `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;
  const doFetch = fetchFn || fetch;
  const res = await doFetch(`https://api.razorpay.com/v1/orders?receipt=${encodeURIComponent(receipt)}&count=100`, {
    method: 'GET',
    signal: AbortSignal.timeout(RAZORPAY_ORDER_TIMEOUT_MS),
    headers: { 'Authorization': authHeader }
  });
  const data: any = await res.json().catch(() => null);
  if (!res.ok || !data || !Array.isArray(data.items)) {
    throw new Error(`Razorpay order lookup failed: HTTP ${res.status}`);
  }
  if (typeof data.count === 'number' && data.count >= 100) throw new Error('Razorpay order lookup returned too many results');
  return data.items.filter((o: any) => o && o.receipt === receipt);
}

/**
 * Creates an order on Razorpay using the official Orders API.
 * Never invoke this from client-side code; strictly server-side.
 */
export async function createRazorpayOrder(
  params: CreateRazorpayOrderParams
): Promise<RazorpayOrderResponse> {
  const { amountInSubunits, currency, receipt, notes, keyId, keySecret, fetchFn } = params;

  if (!amountInSubunits || amountInSubunits <= 0) {
    throw new Error(`Invalid order amount: ${amountInSubunits}`);
  }
  if (!currency) {
    throw new Error('Currency is required');
  }
  if (!keyId || !keySecret) {
    throw new Error('Razorpay credentials (keyId and keySecret) are required to create an order');
  }

  // Unit-testing mock support when explicit test secret is provided
  if (keySecret === 'mock_secret_for_test' || keyId === 'rzp_test_placeholder_mock') {
    return {
      id: `order_${crypto.randomBytes(7).toString('hex')}`,
      entity: 'order',
      amount: amountInSubunits,
      amount_paid: 0,
      amount_due: amountInSubunits,
      currency,
      receipt,
      status: 'created',
      attempts: 0,
      notes: notes || {},
      created_at: Math.floor(Date.now() / 1000)
    };
  }

  const authHeader = `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;
  const doFetch = fetchFn || fetch;

  const res = await doFetch('https://api.razorpay.com/v1/orders', {
    method: 'POST',
    signal: AbortSignal.timeout(RAZORPAY_ORDER_TIMEOUT_MS),
    headers: {
      'Authorization': authHeader,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      amount: amountInSubunits,
      currency,
      receipt,
      payment_capture: 1, // Official Razorpay Orders API: 1 forces auto-capture upon payment
      notes: notes || {}
    })
  });

  const data = await res.json().catch(() => ({}));

  if (!res.ok) {
    const errorDesc = data?.error?.description || res.statusText || 'Unknown Razorpay error';
    throw new Error(`Razorpay Order Creation Failed (${res.status}): ${errorDesc}`);
  }

  return data as RazorpayOrderResponse;
}

/** Reads one gateway order (used to recognise a captured payment that has no storefront record). */
export async function fetchRazorpayOrder(params: { orderId: string; keyId: string; keySecret: string; fetchFn?: typeof fetch }): Promise<{ receipt?: string; notes?: Record<string, string> }> {
  const res = await (params.fetchFn || fetch)(`https://api.razorpay.com/v1/orders/${encodeURIComponent(params.orderId)}`, {
    headers: { Authorization: `Basic ${Buffer.from(`${params.keyId}:${params.keySecret}`).toString('base64')}` },
    signal: AbortSignal.timeout(5000)
  });
  if (!res.ok) throw new Error(`Razorpay order lookup failed (${res.status})`);
  return (await res.json()) as { receipt?: string; notes?: Record<string, string> };
}

/**
 * Fetches payment details from Razorpay to verify payment status, amount, and order ID.
 */
export async function fetchRazorpayPayment(params: {
  paymentId: string;
  keyId: string;
  keySecret: string;
  fetchFn?: typeof fetch;
}): Promise<RazorpayPaymentResponse> {
  const { paymentId, keyId, keySecret, fetchFn } = params;

  if (!paymentId) throw new Error('Payment ID is required');
  if (!keyId || !keySecret) throw new Error('Razorpay credentials required to fetch payment');

  // Unit-testing mock support
  if (keySecret === 'mock_secret_for_test' || keyId === 'rzp_test_placeholder_mock') {
    return {
      id: paymentId,
      entity: 'payment',
      amount: 49900,
      currency: 'INR',
      status: 'captured',
      order_id: 'order_mock',
      invoice_id: null,
      international: false,
      method: 'upi',
      amount_refunded: 0,
      refund_status: null,
      captured: true,
      description: 'Peregrine Storefront Test Payment',
      card_id: null,
      bank: null,
      wallet: null,
      vpa: 'student@upi',
      email: 'scholar@peregrineacademy.in',
      contact: '+971500000000',
      notes: {},
      fee: 0,
      tax: 0,
      error_code: null,
      error_description: null,
      created_at: Math.floor(Date.now() / 1000)
    };
  }

  const authHeader = `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;
  const doFetch = fetchFn || fetch;

  const res = await doFetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`, {
    method: 'GET',
    headers: {
      'Authorization': authHeader
    }
  });

  const data = await res.json().catch(() => ({}));

  if (!res.ok) {
    const errorDesc = data?.error?.description || res.statusText || 'Unknown Razorpay error';
    throw new Error(`Razorpay Payment Fetch Failed (${res.status}): ${errorDesc}`);
  }

  return data as RazorpayPaymentResponse;
}

/**
 * Lists the payments made against a Razorpay order (used to reconcile orders whose browser
 * verification and webhook were both missed). Read-only.
 */
export async function fetchRazorpayOrderPayments(params: {
  razorpayOrderId: string;
  keyId: string;
  keySecret: string;
  fetchFn?: typeof fetch;
}): Promise<RazorpayPaymentResponse[]> {
  const { razorpayOrderId, keyId, keySecret, fetchFn } = params;
  if (!razorpayOrderId) throw new Error('Razorpay order ID is required');
  if (!keyId || !keySecret) throw new Error('Razorpay credentials required to list order payments');
  const authHeader = `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;
  const doFetch = fetchFn || fetch;
  const res = await doFetch(`https://api.razorpay.com/v1/orders/${encodeURIComponent(razorpayOrderId)}/payments`, {
    method: 'GET',
    headers: { 'Authorization': authHeader }
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errorDesc = data?.error?.description || res.statusText || 'Unknown Razorpay error';
    throw new Error(`Razorpay Order Payments Fetch Failed (${res.status}): ${errorDesc}`);
  }
  return Array.isArray(data?.items) ? (data.items as RazorpayPaymentResponse[]) : [];
}

export interface CaptureRazorpayPaymentParams {
  paymentId: string;
  amountInSubunits: number;
  currency: string;
  keyId: string;
  keySecret: string;
  fetchFn?: typeof fetch;
}

/**
 * Server-side explicit capture of an authorized Razorpay payment.
 * Endpoint: POST https://api.razorpay.com/v1/payments/{payment_id}/capture
 * 
 * Required when payments arrive in 'authorized' status (e.g. manual-capture merchant accounts).
 * Digital fulfillment must never occur on merely authorized funds.
 */
export async function captureRazorpayPayment(
  params: CaptureRazorpayPaymentParams
): Promise<RazorpayPaymentResponse> {
  const { paymentId, amountInSubunits, currency, keyId, keySecret, fetchFn } = params;

  if (!paymentId) throw new Error('Payment ID is required to capture payment');
  if (!amountInSubunits || amountInSubunits <= 0) throw new Error(`Invalid capture amount: ${amountInSubunits}`);
  if (!currency) throw new Error('Currency is required to capture payment');
  if (!keyId || !keySecret) throw new Error('Razorpay credentials required to capture payment');

  // Unit-testing mock support
  if (keySecret === 'mock_secret_for_test' || keyId === 'rzp_test_placeholder_mock') {
    return {
      id: paymentId,
      entity: 'payment',
      amount: amountInSubunits,
      currency,
      status: 'captured',
      order_id: 'order_mock',
      invoice_id: null,
      international: false,
      method: 'upi',
      amount_refunded: 0,
      refund_status: null,
      captured: true,
      description: 'Peregrine Storefront Captured Payment',
      card_id: null,
      bank: null,
      wallet: null,
      vpa: 'student@upi',
      email: 'scholar@peregrineacademy.in',
      contact: '+971500000000',
      notes: {},
      fee: 0,
      tax: 0,
      error_code: null,
      error_description: null,
      created_at: Math.floor(Date.now() / 1000)
    };
  }

  const authHeader = `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;
  const doFetch = fetchFn || fetch;

  const res = await doFetch(
    `https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}/capture`,
    {
      method: 'POST',
      headers: {
        'Authorization': authHeader,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        amount: amountInSubunits,
        currency
      })
    }
  );

  const data = await res.json().catch(() => ({}));

  if (!res.ok) {
    const errorDesc = data?.error?.description || res.statusText || 'Unknown capture error';
    // If Razorpay reports that payment was already captured (e.g. concurrent auto-capture or webhook),
    // fetch the latest payment details to confirm captured state rather than failing.
    if (errorDesc.toLowerCase().includes('already captured') || errorDesc.toLowerCase().includes('already been captured')) {
      return await fetchRazorpayPayment({ paymentId, keyId, keySecret, fetchFn });
    }
    throw new Error(`Razorpay Payment Capture Failed (${res.status}): ${errorDesc}`);
  }

  return data as RazorpayPaymentResponse;
}

/**
 * Server-side Razorpay Payment Signature Verification
 * 
 * Never trust client-side redirects or notifications alone.
 * Compares computed HMAC-SHA256 signature against Razorpay response using timingSafeEqual
 * to prevent timing attacks.
 */
export function verifyRazorpayPaymentSignature(params: {
  orderId: string;
  paymentId: string;
  signature: string;
  secret: string;
}): boolean {
  const { orderId, paymentId, signature, secret } = params;

  if (!orderId || !paymentId || !signature || !secret) {
    return false;
  }

  try {
    const payload = `${orderId}|${paymentId}`;
    const expectedSignature = crypto
      .createHmac('sha256', secret)
      .update(payload)
      .digest('hex');

    const expectedBuffer = Buffer.from(expectedSignature, 'utf8');
    const actualBuffer = Buffer.from(signature, 'utf8');

    if (expectedBuffer.length !== actualBuffer.length) {
      return false;
    }

    return crypto.timingSafeEqual(expectedBuffer, actualBuffer);
  } catch {
    return false;
  }
}

/**
 * Server-side Razorpay Webhook Signature Verification
 */
export function verifyRazorpayWebhookSignature(params: {
  rawBody: string | Buffer;
  signature: string;
  webhookSecret: string;
}): boolean {
  const { rawBody, signature, webhookSecret } = params;

  if (!rawBody || !signature || !webhookSecret) {
    return false;
  }

  try {
    const expectedSignature = crypto
      .createHmac('sha256', webhookSecret)
      .update(rawBody)
      .digest('hex');

    const expectedBuffer = Buffer.from(expectedSignature, 'utf8');
    const actualBuffer = Buffer.from(signature, 'utf8');

    if (expectedBuffer.length !== actualBuffer.length) {
      return false;
    }

    return crypto.timingSafeEqual(expectedBuffer, actualBuffer);
  } catch {
    return false;
  }
}

/**
 * Generates an HMAC SHA-256 signature for cross-service bundle handoffs.
 * Used to communicate securely with arabic.peregrineacademy.in /api/bundle-grant.
 */
export function generateHmacHandoffToken(params: {
  payload: string | object;
  secret: string;
}): string {
  const serialized = typeof params.payload === 'string' ? params.payload : JSON.stringify(params.payload);
  return crypto.createHmac('sha256', params.secret).update(serialized).digest('hex');
}
