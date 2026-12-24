/**
 * Vercel Serverless Function Handler for /api/*
 */

import { liveUnavailableSkus } from '../src/lib/provisioning/lms-health.ts';
import crypto from 'node:crypto';
import { handleCreateOrder, handleVerifyPayment, handleRazorpayWebhook, handleResendAccess, RECOVERY_UNAVAILABLE_MESSAGE, handleAdminRetry, handleAdminReconcilePending, liveStorefrontStatus } from '../src/api/orders.ts';
import { isAllowedStorefrontOrigin, storefrontCorsHeaders } from '../src/lib/cors.ts';
import { publicOfferStatus } from '../src/config/promotions.ts';

function generateSupportRef(): string {
  return `PRGN-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
}

export default async function handler(req: any, res: any) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  const origin = req.headers.origin;
  for (const [name, value] of Object.entries(storefrontCorsHeaders(origin))) res.setHeader(name, value);

  if (req.method === 'OPTIONS') {
    res.statusCode = isAllowedStorefrontOrigin(origin) ? 204 : 403;
    res.end();
    return;
  }

  if (origin && !isAllowedStorefrontOrigin(origin)) {
    res.statusCode = 403;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'Origin is not allowed.' }));
    return;
  }

  // Helper to read body if not pre-parsed
  let payload = req.body;
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload);
    } catch {
      payload = {};
    }
  }

  // POST /api/order/create
  if (req.method === 'POST' && pathname === '/api/order/create') {
    const supportRef = generateSupportRef();
    try {
      const result = await handleCreateOrder(payload || {}, {
        razorpayKeyId: process.env.RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID,
        razorpayKeySecret: process.env.RAZORPAY_KEY_SECRET
      });
      res.statusCode = result.success ? 200 : 400;
      res.setHeader('Content-Type', 'application/json');
      if (!result.success) {
        console.error(`[Storefront Diagnostic ${supportRef}] /api/order/create notice:`, result.error);
        res.end(JSON.stringify({ ...result, supportRef }));
      } else {
        res.end(JSON.stringify(result));
      }
    } catch (err: any) {
      console.error(`[Storefront Diagnostic ${supportRef}] /api/order/create exception:`, err.message);
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ success: false, error: 'Internal error. Please contact support and quote this reference.', supportRef }));
    }
    return;
  }

  // GET /api/offer?offer=... (public)
  if (req.method === 'GET' && pathname === '/api/offer') {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify(publicOfferStatus(new URL(req.url || '/', 'http://x').searchParams.get('offer'), undefined, undefined, await liveUnavailableSkus())));
    return;
  }

  // GET /api/storefront/status (public)
  if (req.method === 'GET' && pathname === '/api/storefront/status') {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify(await liveStorefrontStatus()));
    return;
  }

  // POST /api/admin/reconcile-pending (support only; ADMIN_API_TOKEN)
  if (req.method === 'POST' && pathname === '/api/admin/reconcile-pending') {
    const r = await handleAdminReconcilePending(req.headers?.authorization).catch(() => ({ status: 500, body: { success: false, error: 'Internal error' } }));
    res.statusCode = r.status;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(r.body));
    return;
  }

  // POST /api/admin/retry (support only; ADMIN_API_TOKEN)
  if (req.method === 'POST' && pathname === '/api/admin/retry') {
    const r = await handleAdminRetry(req.headers?.authorization, payload || {}).catch(() => ({ status: 500, body: { success: false, error: 'Internal error' } }));
    res.statusCode = r.status;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(r.body));
    return;
  }

  // POST /api/order/resend-access (generic response)
  if (req.method === 'POST' && pathname === '/api/order/resend-access') {
    const result = await handleResendAccess({ email: payload?.email }).catch(() => ({ success: false, code: 'RECOVERY_UNAVAILABLE', message: RECOVERY_UNAVAILABLE_MESSAGE }));
    res.statusCode = result.success ? 200 : 503;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(result));
    return;
  }

  // POST /api/order/verify
  if (req.method === 'POST' && pathname === '/api/order/verify') {
    const supportRef = generateSupportRef();
    try {
      const result = await handleVerifyPayment(
        {
          orderId: payload.orderId,
          razorpayOrderId: payload.razorpayOrderId,
          razorpayPaymentId: payload.razorpayPaymentId,
          razorpaySignature: payload.razorpaySignature,
          consent: typeof payload.consent === "string" ? payload.consent : undefined
        },
        {
          razorpayKeyId: process.env.RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID,
          razorpayKeySecret: process.env.RAZORPAY_KEY_SECRET
        }
      );
      res.statusCode = result.success ? 200 : 400;
      res.setHeader('Content-Type', 'application/json');
      if (!result.success) {
        console.error(`[Storefront Diagnostic ${supportRef}] /api/order/verify notice:`, result.error);
        res.end(JSON.stringify({ ...result, supportRef }));
      } else {
        res.end(JSON.stringify(result));
      }
    } catch (err: any) {
      console.error(`[Storefront Diagnostic ${supportRef}] /api/order/verify exception:`, err.message);
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ success: false, error: 'Internal error. Please contact support and quote this reference.', supportRef }));
    }
    return;
  }

  // POST /api/webhook/razorpay
  if (req.method === 'POST' && pathname === '/api/webhook/razorpay') {
    const supportRef = generateSupportRef();
    try {
      const rawBody = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
      const signature = req.headers['x-razorpay-signature'] || '';
      const result = await handleRazorpayWebhook(rawBody, signature, {
        webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET
      });
      res.statusCode = result.success ? 200 : 400;
      res.setHeader('Content-Type', 'application/json');
      if (!result.success) {
        console.error(`[Storefront Diagnostic ${supportRef}] /api/webhook/razorpay notice:`, result.error);
        res.end(JSON.stringify({ ...result, supportRef }));
      } else {
        res.end(JSON.stringify(result));
      }
    } catch (err: any) {
      console.error(`[Storefront Diagnostic ${supportRef}] /api/webhook/razorpay exception:`, err.message);
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ success: false, error: 'Internal error. Please contact support and quote this reference.', supportRef }));
    }
    return;
  }

  res.statusCode = 404;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ error: 'Endpoint Not Found' }));
}
