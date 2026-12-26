import crypto from 'node:crypto';
import { canSimulateProvisioning } from './runtime.ts';
import { environmentHeaderValue, resolveServiceUrl } from '../environment.ts';

/**
 * Reader & Digital Book Provisioning Adapter
 * 
 * Interacts with https://arabic.peregrineacademy.in
 * Conforms EXACTLY to the Reader contract defined in api/bundle.js:
 * - Product Key: "khaliji-book"
 * - Action: "grant"
 * - Canonical signature: [timestamp, action, orderId, lmsUserId, normalizeEmail(email), productKey].join("\n")
 * - Header: x-bundle-timestamp, x-bundle-signature
 * - Single-use token: payload format with { v: 1, aud: "khaliji-reader", ... }
 */

export interface BookProvisioningParams {
  orderId: string;
  customerEmail: string;
  customerName?: string;
  lmsUserId?: string;
  productKey?: string;
  /** End of access. Omitted only for earlier orders, which keep the access they were sold with. */
  accessExpiresAt?: string;
}

export interface BookProvisioningResult {
  success: boolean;
  claimToken: string;
  claimUrl: string;
  readerUrl: string;
  message: string;
  error?: string;
}

export const KHALIJI_BOOK_PRODUCT_KEY = 'khaliji-book';

function normalizeEmail(email: string): string {
  return (email ?? '').trim().toLowerCase();
}

/**
 * Creates a cryptographically signed handoff claim token conforming to
 * verifyBundleHandoffToken in khaliji-arabic-through-stories/api/bundle.js.
 */
export function generateReaderClaimToken(params: {
  orderId: string;
  email: string;
  secret: string;
  lmsUserId?: string;
  expiresInDays?: number;
  accessExpiresAt?: string;
}): { token: string; expiresAt: string } {
  const expiresInDays = params.expiresInDays || 365;
  const nowSeconds = Math.floor(Date.now() / 1000);
  const expSeconds = nowSeconds + expiresInDays * 86400;
  const expiresAt = new Date(expSeconds * 1000).toISOString();
  
  const payload = {
    v: 1,
    aud: 'khaliji-reader',
    sub: params.lmsUserId || params.orderId,
    order_id: params.orderId,
    email: normalizeEmail(params.email),
    jti: crypto.randomUUID(),
    iat: nowSeconds,
    exp: expSeconds,
    ...(params.accessExpiresAt ? { access_expires_at: params.accessExpiresAt } : {})
  };

  const payloadBase64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto
    .createHmac('sha256', params.secret)
    .update(payloadBase64)
    .digest('hex');

  const token = `${payloadBase64}.${signature}`;
  return { token, expiresAt };
}

/**
 * Computes canonical request signature string for /api/bundle?action=grant
 */
export function computeBundleRequestSignature(params: {
  timestamp: string;
  action: string;
  orderId: string;
  lmsUserId: string;
  email: string;
  productKey: string;
  secret: string;
  accessExpiresAt?: string;
}): string {
  const canonical = [
    params.timestamp,
    params.action,
    params.orderId,
    params.lmsUserId,
    normalizeEmail(params.email),
    params.productKey,
    // Signed only when present, so lifetime grants keep exactly the signature they have today.
    ...(params.accessExpiresAt ? [`access_expires_at=${params.accessExpiresAt}`] : [])
  ].join('\n');

  return crypto.createHmac('sha256', params.secret).update(canonical).digest('hex');
}

export async function provisionBookReader(
  params: BookProvisioningParams,
  options?: {
    readerApiUrl?: string;
    handoffSecret?: string;
    simulate?: boolean;
  }
): Promise<BookProvisioningResult> {
  const secret = options?.handoffSecret || process.env.BUNDLE_HANDOFF_SECRET;
  const resolvedReader = resolveServiceUrl('reader', options?.readerApiUrl || process.env.READER_API_URL);
  const readerBaseUrl = resolvedReader.ok ? resolvedReader.url : 'https://arabic.peregrineacademy.in';
  const productKey = params.productKey || KHALIJI_BOOK_PRODUCT_KEY;
  // The Reader stores this in a uuid column; the order id is a unique uuid per purchase.
  const lmsUserId = params.lmsUserId || params.orderId;
  const normalizedEmail = normalizeEmail(params.customerEmail);

  const simulate = canSimulateProvisioning(options?.simulate);
  if (!simulate && !resolvedReader.ok) {
    return {
      success: false,
      claimToken: '',
      claimUrl: '',
      readerUrl: '',
      message: 'Reader provisioning is not configured for this environment.',
      error: `${resolvedReader.error} Reader access was not granted.`
    };
  }
  if (!simulate && (!secret || secret.length < 32)) {
    return {
      success: false,
      claimToken: '',
      claimUrl: '',
      readerUrl: readerBaseUrl,
      message: 'Reader provisioning is not configured.',
      error: 'BUNDLE_HANDOFF_SECRET is missing or shorter than 32 characters; Reader access was not granted.'
    };
  }

  const { token } = generateReaderClaimToken({
    orderId: params.orderId,
    email: normalizedEmail,
    secret: secret || 'local-only-simulation-secret',
    lmsUserId,
    accessExpiresAt: params.accessExpiresAt
  });

  const claimUrl = `${readerBaseUrl}/claim?token=${encodeURIComponent(token)}`;
  const readerUrl = `${readerBaseUrl}/stories`;

  // Simulation mode for tests / offline preview
  if (simulate) {
    return {
      success: true,
      claimToken: token,
      claimUrl,
      readerUrl,
      message: `Generated reader claim token for ${normalizedEmail}`
    };
  }

  try {
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signature = computeBundleRequestSignature({
      timestamp,
      action: 'grant',
      orderId: params.orderId,
      lmsUserId,
      email: normalizedEmail,
      productKey,
      secret,
      accessExpiresAt: params.accessExpiresAt
    });

    const res = await fetch(`${readerBaseUrl}/api/bundle?action=grant`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-bundle-timestamp': timestamp,
        'x-bundle-signature': signature,
        'X-Peregrine-Environment': environmentHeaderValue()
      },
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify({
        order_id: params.orderId,
        lms_user_id: lmsUserId,
        email: normalizedEmail,
        product_key: productKey,
        ...(params.accessExpiresAt ? { access_expires_at: params.accessExpiresAt } : {})
      })
    });

    if (!res.ok) {
      const errText = await res.text();
      return {
        success: false,
        claimToken: token,
        claimUrl,
        readerUrl,
        message: 'Reader grant API failed',
        error: `HTTP ${res.status}: ${errText}`
      };
    }

    const data = await res.json();
    if (data?.ok !== true || !data.entitlement_id || !['pending', 'granted'].includes(data.status)) {
      throw new Error('Reader did not confirm an active or pending entitlement');
    }
    // A one-year order is delivered only when the Reader confirms the same end date.
    if (params.accessExpiresAt && data.access_expires_at !== params.accessExpiresAt) {
      throw new Error('Reader did not confirm the access end date');
    }
    return {
      success: true,
      claimToken: data.claim_token || token,
      claimUrl: data.claim_url || claimUrl,
      readerUrl,
      message: 'Successfully provisioned digital book access'
    };
  } catch (err: any) {
    return {
      success: false,
      claimToken: token,
      claimUrl,
      readerUrl,
      message: 'Failed to contact reader API',
      error: err.message || String(err)
    };
  }
}
